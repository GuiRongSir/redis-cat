use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyValue {
    pub key: String,
    pub value: CommandValue,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CommandValue {
    Status { value: String },
    Integer { value: i64 },
    String { value: String },
    Array { value: Vec<CommandValue> },
    Map { value: Vec<KeyValue> },
    Error { message: String },
    Empty,
}

impl CommandValue {
    /// Short, single-line preview used by logs and the console collapsed view.
    pub fn preview(&self) -> String {
        match self {
            Self::Status { value } | Self::String { value } => value.clone(),
            Self::Integer { value } => value.to_string(),
            Self::Array { value } => format!("[{} items]", value.len()),
            Self::Map { value } => format!("{{{} entries}}", value.len()),
            Self::Error { message } => format!("ERR {message}"),
            Self::Empty => "(nil)".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandResult {
    pub elapsed_ms: u64,
    pub value: CommandValue,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_result_round_trips() {
        let result = CommandResult {
            elapsed_ms: 3,
            value: CommandValue::Array {
                value: vec![
                    CommandValue::Integer { value: 1 },
                    CommandValue::String {
                        value: "two".into(),
                    },
                ],
            },
        };
        let json = serde_json::to_string(&result).expect("serialize");
        assert!(json.contains("\"elapsedMs\":3"));
        let decoded: CommandResult = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded, result);
    }
}
