//! ACL rules are the server's own vocabulary: only a real instance can say
//! whether `+@read` covers `GET` on `cache:*`, and only a real instance folds
//! the rules an editor wrote into the line `ACL LIST` prints back. These tests
//! write accounts on a live server, log in as them, and take them away again.
//!
//! Ignored by default like the other live tests: they need a Redis on
//! `REDISCAT_LIVE_URL` (or `redis://127.0.0.1:6399`) whose ACL they are free to
//! change. Every account they make is deleted again, and the account names are
//! fixed so a run that died halfway is cleaned up by the next one.
//!
//! ```text
//! redis-server --port 6399 --save '' --appendonly no --daemonize yes
//! cargo test -p redis-core --test live_acl -- --ignored
//! ```

use redis_core::RedisSession;
use rediscat_sdk::{AclUserDraft, CommandValue, ErrorCode};

const PASSWORD: &str = "rediscat-live-secret";

fn base_url() -> String {
    std::env::var("REDISCAT_LIVE_URL").unwrap_or_else(|_| "redis://127.0.0.1:6399".into())
}

/// The same server, reached as one account. The base URL names a server without
/// credentials, so the account is inserted into the authority.
fn url_as(name: &str, password: &str) -> String {
    let base = base_url();
    let rest = base.strip_prefix("redis://").unwrap_or(&base);
    let authority = rest.split('/').next().unwrap_or(rest);
    format!("redis://{name}:{password}@{authority}/0")
}

async fn admin() -> RedisSession {
    RedisSession::connect_url(&base_url())
        .await
        .expect("a live server at the URL under test")
}

/// Removes an account a previous run may have left behind.
async fn forget(admin: &mut RedisSession, name: &str) {
    admin
        .acl_delete_user(name)
        .await
        .unwrap_or_else(|error| panic!("could not clear {name}: {error}"));
}

fn draft(name: &str) -> AclUserDraft {
    AclUserDraft {
        name: name.into(),
        enabled: true,
        nopass: false,
        password: Some(PASSWORD.into()),
        key_patterns: Vec::new(),
        channel_patterns: Vec::new(),
        command_rules: Vec::new(),
    }
}

async fn run(session: &mut RedisSession, command: &[&str]) -> Result<CommandValue, ErrorCode> {
    let args: Vec<String> = command.iter().map(|part| part.to_string()).collect();
    session
        .execute(&args)
        .await
        .map(|result| result.value)
        .map_err(|error| error.to_ipc().code)
}

#[tokio::test]
#[ignore = "needs a Redis on REDISCAT_LIVE_URL"]
async fn a_listing_round_trips_what_the_editor_wrote() {
    const NAME: &str = "rediscat-live-acl-listing";
    let mut admin = admin().await;
    forget(&mut admin, NAME).await;

    admin
        .acl_set_user(&AclUserDraft {
            key_patterns: vec!["cache:*".into(), "tmp:*".into()],
            channel_patterns: vec!["news".into()],
            command_rules: vec!["+@read".into(), "+get".into()],
            ..draft(NAME)
        })
        .await
        .expect("the server should accept the rules");

    let listed = admin.acl_list().await.expect("ACL LIST");
    let account = listed
        .iter()
        .find(|user| user.name == NAME)
        .expect("the account it just wrote is listed");
    assert!(account.enabled);
    assert!(!account.nopass);
    assert_eq!(account.password_hashes.len(), 1, "one password, as a hash");
    assert_eq!(account.key_patterns, ["cache:*", "tmp:*"]);
    assert_eq!(account.channel_patterns, ["news"]);
    // The editor lays its rules over `-@all`, and the server folds `+get` into
    // `+@read` rather than printing both.
    assert!(account.command_rules.contains(&"-@all".to_string()));
    assert!(account.command_rules.contains(&"+@read".to_string()));

    assert!(
        admin
            .acl_categories()
            .await
            .expect("ACL CAT")
            .iter()
            .any(|category| category == "read"),
        "the server names the read category"
    );
    let generated = admin.acl_genpass().await.expect("ACL GENPASS");
    assert_eq!(generated.len(), 64, "a generated password is 256 bits");
    assert!(
        generated
            .chars()
            .all(|character| character.is_ascii_hexdigit())
    );

    assert_eq!(admin.acl_delete_user(NAME).await.expect("delete"), 1);
    // The second delete has nothing left to remove.
    assert_eq!(admin.acl_delete_user(NAME).await.expect("delete"), 0);
}

#[tokio::test]
#[ignore = "needs a Redis on REDISCAT_LIVE_URL"]
async fn an_account_is_held_to_its_rules_and_freed_by_an_edit() {
    const NAME: &str = "rediscat-live-acl-reader";
    const PREFIX: &str = "rediscat:acl:live:";
    let allowed_key = format!("{PREFIX}allowed");
    // Outside the prefix the reader is given, so reading it is a key refusal.
    let other_key = "rediscat:acl:elsewhere".to_string();

    let mut admin = admin().await;
    forget(&mut admin, NAME).await;
    let _ = run(&mut admin, &["DEL", &allowed_key, &other_key]).await;
    run(&mut admin, &["SET", &allowed_key, "visible"])
        .await
        .expect("the admin writes the key the reader may see");

    admin
        .acl_set_user(&AclUserDraft {
            key_patterns: vec![format!("{PREFIX}*")],
            // `ACL WHOAMI` is what the panel reads to mark this connection, so
            // the account is allowed that one subcommand and nothing else
            // outside `+@read`.
            command_rules: vec!["+@read".into(), "+acl|whoami".into()],
            ..draft(NAME)
        })
        .await
        .expect("the server should accept the rules");

    let mut reader = RedisSession::connect_url(&url_as(NAME, PASSWORD))
        .await
        .expect("the account logs in with its password");
    assert_eq!(reader.acl_whoami().await.expect("ACL WHOAMI"), NAME);

    let value = run(&mut reader, &["GET", &allowed_key])
        .await
        .expect("a read inside its key patterns is allowed");
    assert_eq!(
        value,
        CommandValue::String {
            value: "visible".into()
        }
    );

    // `+@read` does not cover a write, and the key patterns do not reach
    // outside the prefix: both refusals are the server's, not the client's.
    assert_eq!(
        run(&mut reader, &["SET", &allowed_key, "changed"]).await,
        Err(ErrorCode::NoPermission),
        "a write command is outside +@read"
    );
    assert_eq!(
        run(&mut reader, &["GET", &other_key]).await,
        Err(ErrorCode::NoPermission),
        "a read outside the key patterns is refused too"
    );

    // An edit applies to the connection already open, so the same session is
    // asked again after the account grows.
    admin
        .acl_set_user(&AclUserDraft {
            key_patterns: vec!["*".into()],
            command_rules: vec!["+@all".into()],
            ..draft(NAME)
        })
        .await
        .expect("the server should accept the wider rules");
    run(&mut reader, &["SET", &allowed_key, "changed"])
        .await
        .expect("the wider rules cover the write");
    assert_eq!(
        run(&mut reader, &["GET", &allowed_key]).await,
        Ok(CommandValue::String {
            value: "changed".into()
        })
    );

    run(&mut admin, &["DEL", &allowed_key, &other_key])
        .await
        .expect("the keys the test made are removed");
    assert_eq!(admin.acl_delete_user(NAME).await.expect("delete"), 1);
}

#[tokio::test]
#[ignore = "needs a Redis on REDISCAT_LIVE_URL"]
async fn an_account_that_is_gone_cannot_log_in() {
    const NAME: &str = "rediscat-live-acl-ghost";
    let mut admin = admin().await;
    forget(&mut admin, NAME).await;
    admin
        .acl_set_user(&AclUserDraft {
            key_patterns: vec!["*".into()],
            command_rules: vec!["+@all".into()],
            ..draft(NAME)
        })
        .await
        .expect("the server should create the account");

    let mut ghost = RedisSession::connect_url(&url_as(NAME, PASSWORD))
        .await
        .expect("the account logs in while it exists");
    ghost.ping().await.expect("PING");
    drop(ghost);

    assert_eq!(admin.acl_delete_user(NAME).await.expect("delete"), 1);
    // A deleted account cannot log in; the failure names the credentials, not
    // the socket, so the UI asks for a password instead of a restart.
    let refused = match RedisSession::connect_url(&url_as(NAME, PASSWORD)).await {
        Ok(_) => panic!("a deleted account cannot log in"),
        Err(error) => error,
    };
    assert_eq!(refused.to_ipc().code, ErrorCode::AuthFailed);
}
