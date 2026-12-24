//! `--output-schema` shape validation shared between `codeg-cli` and the runtime.

use serde_json::Value;

/// The largest schema a run takes, compact: it goes with the tool's
/// definition into every request the agent makes to its model.
pub const MAX_OUTPUT_SCHEMA_BYTES: usize = 64 * 1024;

/// The checks that need no compiled schema — also made by `codeg-cli` before
/// it sends one: a JSON object, at most [`MAX_OUTPUT_SCHEMA_BYTES`], whose
/// root takes objects only.
pub fn check_shape(schema: &Value) -> Result<(), String> {
    let Some(root) = schema.as_object() else {
        return Err("an output schema is a JSON object".into());
    };
    let size = serde_json::to_vec(schema).map(|b| b.len()).unwrap_or(0);
    if size > MAX_OUTPUT_SCHEMA_BYTES {
        return Err(format!(
            "the output schema is {size} bytes; it may be {} KiB at most",
            MAX_OUTPUT_SCHEMA_BYTES / 1024
        ));
    }
    let takes_objects_only = match root.get("type") {
        Some(Value::String(t)) => t == "object",
        Some(Value::Array(types)) => types.len() == 1 && types[0] == "object",
        _ => false,
    };
    if !takes_objects_only {
        return Err(
            "the output schema's root must say \"type\": \"object\": the result is \
             handed in as a tool's arguments, which are an object. Put a list or a single \
             value in a property of one"
                .into(),
        );
    }
    Ok(())
}
