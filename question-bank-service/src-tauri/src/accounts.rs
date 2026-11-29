use crate::model::{now, read_json, write_json};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

pub type ApiError = (u16, String);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: String,
    pub username: String,
    pub password_hash: String,
    pub role: String,
    pub enabled: bool,
    pub created_at: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Accounts {
    pub version: u32,
    /// 令牌 -> 用户 id，退出登录时删除。
    pub tokens: BTreeMap<String, String>,
    pub users: Vec<User>,
}

impl Default for Accounts {
    fn default() -> Self {
        Self {
            version: 1,
            tokens: BTreeMap::new(),
            users: vec![],
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicUser {
    pub id: String,
    pub username: String,
    pub role: String,
    pub enabled: bool,
    pub created_at: u64,
}

impl From<&User> for PublicUser {
    fn from(user: &User) -> Self {
        Self {
            id: user.id.clone(),
            username: user.username.clone(),
            role: user.role.clone(),
            enabled: user.enabled,
            created_at: user.created_at,
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hash(password: &str) -> String {
    let salt = uuid::Uuid::new_v4().simple().to_string();
    let digest = Sha256::digest(format!("{salt}{password}").as_bytes());
    format!("sha256:{salt}:{}", hex(&digest))
}

fn verify(stored: &str, password: &str) -> bool {
    let mut parts = stored.split(':');
    match (parts.next(), parts.next(), parts.next()) {
        (Some("sha256"), Some(salt), Some(expected)) => {
            hex(&Sha256::digest(format!("{salt}{password}").as_bytes())) == expected
        }
        _ => false,
    }
}

fn valid_username(name: &str) -> bool {
    (3..=32).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn valid_password(password: &str) -> bool {
    password.chars().count() >= 6 && password.chars().count() <= 128
}

fn path(dir: &Path) -> std::path::PathBuf {
    dir.join("accounts.json")
}

/// 读取账户库；文件不存在或缺少 admin 时补写内置管理员，不覆盖已有账户。
pub fn load(dir: &Path) -> Result<Accounts, ApiError> {
    let file = path(dir);
    let mut accounts: Accounts = if file.exists() {
        read_json(&file).map_err(|error| (500, error))?
    } else {
        Accounts::default()
    };
    if !accounts.users.iter().any(|user| user.username == "admin") {
        accounts.users.push(User {
            id: uuid::Uuid::new_v4().to_string(),
            username: "admin".into(),
            password_hash: hash("admin"),
            role: "admin".into(),
            enabled: true,
            created_at: now(),
        });
        write_json(&file, &accounts).map_err(|error| (500, error))?;
    }
    Ok(accounts)
}

fn save(dir: &Path, accounts: &Accounts) -> Result<(), ApiError> {
    write_json(&path(dir), accounts).map_err(|error| (500, error))
}

pub fn list(dir: &Path) -> Result<Vec<PublicUser>, ApiError> {
    Ok(load(dir)?.users.iter().map(PublicUser::from).collect())
}

pub fn from_token(dir: &Path, token: &str) -> Result<Option<PublicUser>, ApiError> {
    let accounts = load(dir)?;
    let Some(user_id) = accounts.tokens.get(token) else {
        return Ok(None);
    };
    Ok(accounts
        .users
        .iter()
        .find(|user| &user.id == user_id && user.enabled)
        .map(PublicUser::from))
}

pub fn register(dir: &Path, username: &str, password: &str) -> Result<PublicUser, ApiError> {
    let username = username.trim();
    if !valid_username(username) {
        return Err((400, "用户名需为 3～32 位字母、数字、下划线或连字符".into()));
    }
    if !valid_password(password) {
        return Err((400, "密码至少 6 位".into()));
    }
    let mut accounts = load(dir)?;
    if accounts.users.iter().any(|user| user.username.eq_ignore_ascii_case(username)) {
        return Err((409, "用户名已被占用".into()));
    }
    let user = User {
        id: uuid::Uuid::new_v4().to_string(),
        username: username.into(),
        password_hash: hash(password),
        role: "member".into(),
        // 自助注册的账号需管理员开通后才能提交修改。
        enabled: false,
        created_at: now(),
    };
    let public = PublicUser::from(&user);
    accounts.users.push(user);
    save(dir, &accounts)?;
    Ok(public)
}

pub fn login(dir: &Path, username: &str, password: &str) -> Result<(String, PublicUser), ApiError> {
    let mut accounts = load(dir)?;
    let index = accounts
        .users
        .iter()
        .position(|user| user.username == username.trim())
        .ok_or((401, "用户名或密码错误".into()))?;
    if !verify(&accounts.users[index].password_hash, password) {
        return Err((401, "用户名或密码错误".into()));
    }
    if !accounts.users[index].enabled {
        return Err((403, "账号等待管理员开通".into()));
    }
    let token = uuid::Uuid::new_v4().to_string();
    let user_id = accounts.users[index].id.clone();
    accounts.tokens.insert(token.clone(), user_id);
    let public = PublicUser::from(&accounts.users[index]);
    save(dir, &accounts)?;
    Ok((token, public))
}

pub fn logout(dir: &Path, token: &str) -> Result<(), ApiError> {
    let mut accounts = load(dir)?;
    if accounts.tokens.remove(token).is_some() {
        save(dir, &accounts)?;
    }
    Ok(())
}

pub fn create(
    dir: &Path,
    username: &str,
    password: &str,
    role: &str,
    enabled: bool,
) -> Result<PublicUser, ApiError> {
    let username = username.trim();
    if !valid_username(username) {
        return Err((400, "用户名需为 3～32 位字母、数字、下划线或连字符".into()));
    }
    if !valid_password(password) {
        return Err((400, "密码至少 6 位".into()));
    }
    if !["admin", "member"].contains(&role) {
        return Err((400, "角色只能是 admin 或 member".into()));
    }
    let mut accounts = load(dir)?;
    if accounts.users.iter().any(|user| user.username.eq_ignore_ascii_case(username)) {
        return Err((409, "用户名已被占用".into()));
    }
    let user = User {
        id: uuid::Uuid::new_v4().to_string(),
        username: username.into(),
        password_hash: hash(password),
        role: role.into(),
        enabled,
        created_at: now(),
    };
    let public = PublicUser::from(&user);
    accounts.users.push(user);
    save(dir, &accounts)?;
    Ok(public)
}

pub fn set_enabled(dir: &Path, id: &str, enabled: bool) -> Result<PublicUser, ApiError> {
    let mut accounts = load(dir)?;
    let user = accounts
        .users
        .iter_mut()
        .find(|user| user.id == id)
        .ok_or((404, "账号不存在".into()))?;
    if user.username == "admin" && !enabled {
        return Err((400, "内置管理员账号不能停用".into()));
    }
    user.enabled = enabled;
    let public = PublicUser::from(&*user);
    if !enabled {
        // 停用后立即失效该账号所有令牌。
        accounts.tokens.retain(|_, user_id| user_id != id);
    }
    save(dir, &accounts)?;
    Ok(public)
}

/// 账户库初始建立（首次启动时写入内置 admin/admin）。
pub fn ensure(dir: &Path) -> Result<(), ApiError> {
    load(dir).map(|_| ())
}
