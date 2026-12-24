//! Notes the model writes between its tool calls, told apart from its
//! reasoning.
//!
//! From Opus 5 on, the API does not return such a note ("Now I'll check the
//! tests.") as a `text` block but as a `thinking` block holding its summary, and
//! Claude Code writes the block to the transcript as it came. Only the block's
//! signature says which of the two it is. Claude Code's own terminal draws the
//! note as part of the reply, and so does claude-agent-acp since 0.119.0
//! (`src/narration.ts`, #1885): it sends the note as an `agent_message_chunk`.
//! The parser follows the same rule, or a note that was in the reply while the
//! session ran would sit among the thinking once the session is reopened.

use base64::alphabet::STANDARD;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use base64::Engine;
use serde_json::Value;

/// Reads a signature with or without its `=` padding, as the adapter does.
const SIGNATURE_BASE64: GeneralPurpose = GeneralPurpose::new(
    &STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// The words of `block` when it is a `thinking` block holding a note.
///
/// `None` for the model's reasoning, which a missing or unreadable signature
/// means too, and for a block with no words: `thinking.display: "omitted"`
/// leaves those, and an empty note is nothing to show.
pub(super) fn narration_text(block: &Value) -> Option<&str> {
    if block.get("type")?.as_str()? != "thinking" {
        return None;
    }
    let text = block.get("thinking")?.as_str()?;
    if text.is_empty() {
        return None;
    }
    let signature = SIGNATURE_BASE64
        .decode(block.get("signature")?.as_str()?)
        .ok()?;
    (signed_kind(&signature)? == b"narration").then_some(text)
}

/// The kind of block a signature names: `narration`, or `thinking` for the
/// model's reasoning. The signature is a protobuf message whose field 2 holds a
/// header in its field 1, and the header's field 8 is the kind.
fn signed_kind(signature: &[u8]) -> Option<&[u8]> {
    [2, 1, 8].into_iter().try_fold(signature, bytes_field)
}

/// The first length-delimited field number `field` of the protobuf `message`.
/// Skips the varint fields on the way; any other wire type ends the reading, as
/// in the adapter.
fn bytes_field(mut message: &[u8], field: u64) -> Option<&[u8]> {
    while !message.is_empty() {
        let key = varint(&mut message)?;
        match key & 7 {
            0 => {
                varint(&mut message)?;
            }
            2 => {
                let length = usize::try_from(varint(&mut message)?).ok()?;
                let value = message.get(..length)?;
                if key >> 3 == field {
                    return Some(value);
                }
                message = &message[length..];
            }
            _ => return None,
        }
    }
    None
}

/// Takes one base-128 varint off the front of `message`.
fn varint(message: &mut &[u8]) -> Option<u64> {
    let mut value = 0;
    for shift in (0..64).step_by(7) {
        let (&byte, rest) = message.split_first()?;
        *message = rest;
        value |= u64::from(byte & 0x7f) << shift;
        if byte < 0x80 {
            return Some(value);
        }
    }
    None
}

/// Signatures with the field layout of real ones around made-up bytes.
#[cfg(test)]
pub(super) mod signatures {
    pub(in crate::parsers::claude) const NARRATION: &str = "CAQSjAIKEgisAhgCOAFCCW5hcnJhdGlvbhIPbWFkZS11cC1ub25jZS0xGg1tYWRlLXVwLXRhZy0xIgttYWRlLXVwLWtleSrIAQAHDhUcIyoxOD9GTVRbYmlwd36FjJOaoaivtr3Ey9LZ4Ofu9fwDChEYHyYtNDtCSVBXXmVsc3qBiI+WnaSrsrnAx87V3OPq8fj/Bg0UGyIpMDc+RUxTWmFob3Z9hIuSmaCnrrW8w8rR2N/m7fT7AgkQFx4lLDM6QUhPVl1ka3J5gIeOlZyjqrG4v8bN1Nvi6fD3/gUMExohKC82PURLUllgZ251fIOKkZifpq20u8LJ0Nfe5ezz+gEIDxYdJCsyOUBHTlVcY2pxGAE=";
    pub(in crate::parsers::claude) const THINKING: &str = "CAQSiwIKEQisAhgCOAFCCHRoaW5raW5nEg9tYWRlLXVwLW5vbmNlLTEaDW1hZGUtdXAtdGFnLTEiC21hZGUtdXAta2V5KsgBAAcOFRwjKjE4P0ZNVFtiaXB3foWMk5qhqK+2vcTL0tng5+71/AMKERgfJi00O0JJUFdeZWxzeoGIj5adpKuyucDHztXc4+rx+P8GDRQbIikwNz5FTFNaYWhvdn2Ei5KZoKeutbzDytHY3+bt9PsCCRAXHiUsMzpBSE9WXWRrcnmAh46VnKOqsbi/xs3U2+Lp8Pf+BQwTGiEoLzY9REtSWWBnbnV8g4qRmJ+mrbS7wsnQ197l7PP6AQgPFh0kKzI5QEdOVVxjanEYAQ==";
}

#[cfg(test)]
mod tests {
    use base64::engine::general_purpose;
    use serde_json::json;

    use super::*;

    fn block(signature: Value) -> Value {
        json!({ "type": "thinking", "thinking": "Now the tests.", "signature": signature })
    }

    #[test]
    fn the_signature_tells_a_note_from_reasoning() {
        assert_eq!(
            narration_text(&block(json!(signatures::NARRATION))),
            Some("Now the tests.")
        );
        assert_eq!(narration_text(&block(json!(signatures::THINKING))), None);
        // The padding is optional.
        assert_eq!(
            narration_text(&block(json!(signatures::NARRATION.trim_end_matches('=')))),
            Some("Now the tests.")
        );
    }

    #[test]
    fn a_missing_or_unreadable_signature_means_reasoning() {
        for signature in [
            json!(null),
            json!(7),
            json!(""),
            json!("sig"),
            json!("not base64!"),
            // Cut short inside the header.
            json!(&signatures::NARRATION[..24]),
        ] {
            assert_eq!(
                narration_text(&block(signature.clone())),
                None,
                "{signature}"
            );
        }
        assert_eq!(
            narration_text(&json!({ "type": "thinking", "thinking": "Now the tests." })),
            None
        );
        // Bytes that are no such message: an unknown wire type, a length past
        // the end, a varint that never ends, the kind outside its header.
        for bytes in [
            &[0x0d, 1, 2, 3, 4][..],
            &[0x12, 0x7f, 0x0a],
            &[0xff; 12],
            b"\x42\x09narration",
        ] {
            let signature = general_purpose::STANDARD.encode(bytes);
            assert_eq!(narration_text(&block(json!(signature))), None, "{bytes:?}");
        }
    }

    #[test]
    fn only_a_thinking_block_with_words_is_a_note() {
        for (kind, text) in [("thinking", ""), ("redacted_thinking", "x"), ("text", "x")] {
            let block =
                json!({ "type": kind, "thinking": text, "signature": signatures::NARRATION });
            assert_eq!(narration_text(&block), None, "{block}");
        }
    }
}
