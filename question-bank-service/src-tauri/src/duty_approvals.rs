use crate::model::{now, read_json, write_json};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

pub type ApiError = (u16, String);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Approval {
    pub id: String,
    pub batch_id: String,
    pub account: String,
    pub account_name: String,
    pub resource_id: String,
    pub relative: String,
    /// 提交的标注：key -> value（不含 expected，审批通过即覆盖）。
    pub changes: BTreeMap<String, Value>,
    pub target_revision: u64,
    pub created_at: u64,
}

impl Default for Approval {
    fn default() -> Self {
        Self {
            id: String::new(),
            batch_id: String::new(),
            account: String::new(),
            account_name: String::new(),
            resource_id: String::new(),
            relative: String::new(),
            changes: BTreeMap::new(),
            target_revision: 0,
            created_at: 0,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Approvals {
    pub version: u32,
    pub items: Vec<Approval>,
}

/// 与 duty-shared 相同算法：发布表身份决定文件名。
pub fn key(resource_id: &str, relative: &str) -> String {
    format!("{:x}", Sha256::digest(format!("{resource_id}/{relative}").as_bytes()))
}

fn dir(data_dir: &Path) -> PathBuf {
    data_dir.join("duty-approvals")
}

fn file(data_dir: &Path, key: &str) -> PathBuf {
    dir(data_dir).join(format!("{key}.json"))
}

fn load(data_dir: &Path, key: &str) -> Result<Approvals, ApiError> {
    let path = file(data_dir, key);
    if !path.exists() {
        return Ok(Approvals { version: 1, items: vec![] });
    }
    read_json(&path).map_err(|error| (500, error))
}

fn save(data_dir: &Path, key: &str, approvals: &Approvals) -> Result<(), ApiError> {
    write_json(&file(data_dir, key), approvals).map_err(|error| (500, error))
}

/// 入队；同一 batch 已存在则原样返回（幂等）。
pub fn add(data_dir: &Path, mut approval: Approval) -> Result<Approval, ApiError> {
    let key = key(&approval.resource_id, &approval.relative);
    let mut approvals = load(data_dir, &key)?;
    if let Some(existing) = approvals.items.iter().find(|item| item.batch_id == approval.batch_id) {
        return Ok(existing.clone());
    }
    if approval.id.is_empty() {
        approval.id = uuid::Uuid::new_v4().to_string();
    }
    approval.created_at = now();
    approvals.version = 1;
    approvals.items.push(approval.clone());
    save(data_dir, &key, &approvals)?;
    Ok(approval)
}

/// 扫描全部待审项，按提交时间倒序。
pub fn list_all(data_dir: &Path) -> Result<Vec<Approval>, ApiError> {
    let mut items = vec![];
    if let Ok(entries) = std::fs::read_dir(dir(data_dir)) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("json") {
                continue;
            }
            if let Ok(approvals) = read_json::<Approvals>(&path) {
                items.extend(approvals.items);
            }
        }
    }
    items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(items)
}

pub fn mine(data_dir: &Path, account: &str) -> Result<Vec<Approval>, ApiError> {
    Ok(list_all(data_dir)?
        .into_iter()
        .filter(|item| item.account == account)
        .collect())
}

pub fn find(data_dir: &Path, approval_id: &str) -> Result<Option<Approval>, ApiError> {
    Ok(list_all(data_dir)?
        .into_iter()
        .find(|item| item.id == approval_id))
}

pub fn remove(data_dir: &Path, approval: &Approval) -> Result<(), ApiError> {
    let key = key(&approval.resource_id, &approval.relative);
    let mut approvals = load(data_dir, &key)?;
    approvals.items.retain(|item| item.id != approval.id);
    approvals.version = 1;
    save(data_dir, &key, &approvals)
}
