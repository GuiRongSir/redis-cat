use std::collections::BTreeMap;

/// Parsed output of `INFO [section]`, keeping the raw text for the raw view.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InfoSnapshot {
    pub sections: BTreeMap<String, BTreeMap<String, String>>,
    pub raw: String,
}

impl InfoSnapshot {
    pub fn parse(raw: impl Into<String>) -> Self {
        let raw = raw.into();
        let mut sections: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
        let mut current = String::from("default");

        for line in raw.lines() {
            let line = line.trim_end_matches('\r').trim();
            if line.is_empty() {
                continue;
            }
            if let Some(section) = line.strip_prefix("# ") {
                current = section.trim().to_string();
                sections.entry(current.clone()).or_default();
                continue;
            }
            if let Some((key, value)) = line.split_once(':') {
                sections
                    .entry(current.clone())
                    .or_default()
                    .insert(key.trim().to_string(), value.trim().to_string());
            }
        }

        Self { sections, raw }
    }

    pub fn get(&self, section: &str, key: &str) -> Option<&str> {
        self.sections
            .get(section)
            .and_then(|values| values.get(key))
            .map(String::as_str)
    }

    pub fn server_version(&self) -> Option<&str> {
        self.get("Server", "redis_version")
            .or_else(|| self.get("server", "redis_version"))
    }

    pub fn role(&self) -> Option<&str> {
        self.get("Replication", "role")
            .or_else(|| self.get("replication", "role"))
    }

    pub fn redis_mode(&self) -> Option<&str> {
        self.get("Server", "redis_mode")
            .or_else(|| self.get("server", "redis_mode"))
    }

    pub fn section_names(&self) -> impl Iterator<Item = &str> {
        self.sections.keys().map(String::as_str)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "# Server\r\nredis_version:7.2.4\r\nredis_mode:standalone\r\nos:Darwin\r\n\r\n# Clients\r\nconnected_clients:2\r\n\r\n# Replication\r\nrole:master\r\n";

    #[test]
    fn parses_sections_and_values() {
        let info = InfoSnapshot::parse(SAMPLE);
        assert_eq!(info.server_version(), Some("7.2.4"));
        assert_eq!(info.redis_mode(), Some("standalone"));
        assert_eq!(info.role(), Some("master"));
        assert_eq!(info.get("Clients", "connected_clients"), Some("2"));
        assert_eq!(info.section_names().count(), 3);
    }

    #[test]
    fn handles_values_containing_colons() {
        let info = InfoSnapshot::parse("# Server\nconfig_file:/etc/redis/redis.conf\n");
        assert_eq!(
            info.get("Server", "config_file"),
            Some("/etc/redis/redis.conf")
        );
    }

    /// The comparison page diffs two answers as they arrived, so the text has to
    /// come through whole: no trimming, no re-ordering, blank lines and all.
    #[test]
    fn keeps_the_answer_verbatim() {
        let info = InfoSnapshot::parse(SAMPLE);
        assert_eq!(info.raw, SAMPLE);
    }
}
