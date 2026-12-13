use crate::model::{read_json, valid_id, write_json};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, fs, io::ErrorKind, path::{Path, PathBuf}};

pub type ApiError = (u16, String);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Entry {
    pub version: String,
    pub value: Value,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Decision {
    /// 审批单 ID；写入条目时用作版本号 `approve-{审批单 ID}`。
    pub approval: String,
    /// 本次批复的唯一标记，同一审批单分多次批复时也不会重复。
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub approved: Vec<String>,
    #[serde(default)]
    pub rejected: Vec<String>,
    #[serde(default)]
    pub at: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Snapshot {
    pub revision: u64,
    pub entries: BTreeMap<String, Entry>,
    /// 最近若干次批复结果：提交者据此得知自己的修改已通过或被驳回。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub decisions: Vec<Decision>,
}

#[derive(Default, Deserialize, Serialize)]
struct Document {
    #[serde(flatten)]
    snapshot: Snapshot,
    recent: Vec<String>,
}

#[derive(Deserialize)]
struct Change {
    expected: Option<String>,
    value: Value,
    #[serde(default, deserialize_with = "optional_value")]
    before: Option<Value>,
    #[serde(default, deserialize_with = "optional_value")]
    reference: Option<Value>,
}

fn optional_value<'de, D: serde::Deserializer<'de>>(reader: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(reader).map(Some)
}

fn role_post_key(post: &Value) -> String {
    let name = post["name"].as_str().unwrap_or_default();
    if name.is_empty() { format!("unassigned/{}", post["person"]) } else { format!("post/{name}") }
}

pub fn role_fields(role: &Value) -> BTreeMap<String, Value> {
    let mut fields = BTreeMap::new();
    for name in ["leader", "leaderLabel", "shiftType"] {
        if !role[name].is_null() { fields.insert(name.into(), role[name].clone()); }
    }
    let mut posts: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for post in role["posts"].as_array().into_iter().flatten() {
        posts.entry(role_post_key(post)).or_default().push(post.clone());
    }
    for (key, mut values) in posts {
        values.sort_by_key(Value::to_string);
        fields.insert(key, Value::Array(values));
    }
    fields
}

pub fn changed_role_fields(before: &Value, after: &Value) -> Vec<String> {
    let a = role_fields(before);
    let b = role_fields(after);
    a.keys().chain(b.keys()).collect::<std::collections::BTreeSet<_>>().into_iter()
        .filter(|key| a.get(*key) != b.get(*key)).cloned().collect()
}

pub fn replace_role_fields(role: &Value, source: &Value, keys: &[String]) -> Value {
    let mut result = role.clone();
    if let Some(object) = result.as_object_mut() {
        for key in keys.iter().filter(|key| matches!(key.as_str(), "leader" | "leaderLabel" | "shiftType")) {
            if let Some(value) = source.get(key) { object.insert(key.clone(), value.clone()); }
            else { object.remove(key); }
        }
        let replaced = |post: &&Value| keys.contains(&role_post_key(post));
        let posts = role["posts"].as_array().into_iter().flatten().filter(|post| !replaced(post))
            .chain(source["posts"].as_array().into_iter().flatten().filter(replaced)).cloned().collect();
        object.insert("posts".into(), Value::Array(posts));
    }
    result
}

pub fn same_annotation(key: &str, left: &Value, right: &Value) -> bool {
    if left == right { return true; }
    if left.is_null() || right.is_null() {
        return key.starts_with("drill/") && [left, right].iter().any(|value| value.as_array().is_some_and(Vec::is_empty));
    }
    key.starts_with("role/") && changed_role_fields(left, right).is_empty()
}

pub fn apply_operation(key: &str, current: &Value, before: Option<&Value>, after: &Value) -> Result<Value, ApiError> {
    let Some(before) = before else { return Ok(after.clone()); };
    if same_annotation(key, current, after) { return Ok(current.clone()); }
    if key.starts_with("role/") && current.is_object() && before.is_object() && after.is_object() {
        let keys = changed_role_fields(before, after);
        let old = role_fields(before);
        let new = role_fields(after);
        let live = role_fields(current);
        if keys.iter().any(|key| live.get(key) != old.get(key) && live.get(key) != new.get(key)) {
            return Err((409, "该岗位已有其他修改，请刷新后重新提交".into()));
        }
        return Ok(replace_role_fields(current, after, &keys));
    }
    if !same_annotation(key, current, before) {
        return Err((409, "该标注已有其他修改，请刷新后重新提交".into()));
    }
    Ok(after.clone())
}

#[derive(Deserialize)]
struct Batch {
    id: String,
    changes: BTreeMap<String, Change>,
    #[serde(rename = "anonymousSubmitter")]
    anonymous_submitter: Option<String>,
}

fn load(file: &Path) -> Result<Document, ApiError> {
    if !file.exists() {
        return Ok(Document::default());
    }
    read_json(file).map_err(|error| (500, error))
}

pub fn read(file: &Path) -> Result<Snapshot, ApiError> {
    Ok(load(file)?.snapshot)
}

fn regular_file(path: &Path) -> Result<bool, ApiError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_file() => Ok(true),
        Ok(_) => Err((500, "共享标注路径必须是普通文件".into())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err((500, error.to_string())),
    }
}

/// The caller holds the shared-duty lock while checking and migrating the document.
pub fn beside_workbook(workbook: &Path, legacy: &Path) -> Result<PathBuf, ApiError> {
    let filename = workbook.file_name().ok_or((404, "找不到发布排班表".into()))?;
    let mut sidecar = std::ffi::OsString::from(".");
    sidecar.push(filename);
    sidecar.push(".annotations.json");
    let document = workbook.with_file_name(sidecar);
    regular_file(&document.with_extension("tmp"))?;
    if !regular_file(&document)? && regular_file(legacy)? {
        let previous = load(legacy)?;
        write_json(&document, &previous).map_err(|error| (500, error))?;
    }
    Ok(document)
}

fn date_key(date: &str) -> bool {
    date.len() == 10 && date.bytes().enumerate().all(|(index, byte)|
        if index == 4 || index == 7 { byte == b'-' } else { byte.is_ascii_digit() })
}

fn text(value: &Value, max: usize) -> bool {
    value.as_str().is_some_and(|s| !s.trim().is_empty() && s.len() <= max)
}

fn optional_text(value: &Value, max: usize) -> bool {
    value.is_null() || value.as_str().is_some_and(|s| s.len() <= max)
}

fn validate(key: &str, value: &Value) -> bool {
    let parts: Vec<_> = key.split('/').collect();
    let matches_date = |item: &Value, date: &str| item.is_object() && item["date"] == date;
    let valid_group = |group: &str| matches!(group, "" | "A" | "B" | "C" | "D");
    match parts.as_slice() {
        ["drill", date, group] if date_key(date) && valid_group(group) => value.is_null()
            || value.as_array().is_some_and(|drills| drills.len() <= 256 && drills.iter().all(|drill|
                matches_date(drill, date) && drill["group"] == *group && text(&drill["name"], 4000))),
        ["role", date, group, category] if date_key(date) && valid_group(group) && matches!(*category, "white" | "night") => {
            value.is_null() || (matches_date(value, date) && value["group"] == *group
                && match value["shiftType"].as_str() {
                    Some("night") => *category == "night",
                    Some("morning" | "noon" | "allday") => *category == "white",
                    _ => false,
                }
                && optional_text(&value["leader"], 256) && optional_text(&value["leaderLabel"], 256)
                && value["posts"].as_array().is_some_and(|posts| posts.len() <= 256 && posts.iter().all(|post|
                    // 岗位名允许留空：只保留人员在名单中。
                    optional_text(&post["name"], 512) && text(&post["person"], 256)
                    && (post["kind"].is_null() || matches!(post["kind"].as_str(), Some("patrol" | "cleaning" | "report" | "rest"))))))
        }
        ["shift", date] if date_key(date) => value.as_array().is_some_and(|shifts| {
            let mut ids = std::collections::HashSet::new();
            shifts.len() <= 512 && shifts.iter().all(|shift|
                matches_date(shift, date) && text(&shift["id"], 256)
                && ids.insert(shift["id"].as_str().unwrap_or_default())
                && matches!(shift["shiftType"].as_str(), Some("night" | "morning" | "noon" | "allday"))
                && shift["tasks"].as_array().is_some_and(|tasks| tasks.len() <= 64 && tasks.iter().all(|t| optional_text(t, 4000)))
                && optional_text(&shift["group"], 40) && optional_text(&shift["personInCharge"], 256)
                && optional_text(&shift["notes"], 4000) && optional_text(&shift["startTime"], 32)
                && optional_text(&shift["endTime"], 32) && optional_text(&shift["originGroup"], 40)
                && optional_text(&shift["originDate"], 32))
        }),
        _ => false,
    }
}

pub fn save(file: &Path, body: &[u8]) -> Result<(u16, Snapshot, bool), ApiError> {
    if body.len() > 2 * 1024 * 1024 {
        return Err((413, "单次共享修改超过 2 MiB".into()));
    }
    let batch: Batch = serde_json::from_slice(body).map_err(|_| (400, "共享标注格式无效".into()))?;
    if !valid_id(&batch.id) || batch.changes.is_empty() || batch.changes.len() > 2000
        || batch.changes.iter().any(|(key, change)| {
            change.expected.as_deref().is_some_and(|id| !valid_id(id)) || !validate(key, &change.value)
        })
    {
        return Err((400, "共享标注的日期、班组或内容无效".into()));
    }

    let mut doc = load(file)?;
    if doc.recent.contains(&batch.id) {
        return Ok((200, doc.snapshot, false));
    }
    let mut updates = vec![];
    for (key, change) in batch.changes {
        let entry = doc.snapshot.entries.get(&key);
        let reference = entry.map(|entry| &entry.value).or(change.reference.as_ref());
        if reference.is_some_and(|value| same_annotation(&key, value, &change.value)) { continue; }
        let value = if key.starts_with("role/") && change.before.is_some() && reference.is_some() {
            match apply_operation(&key, reference.unwrap(), change.before.as_ref(), &change.value) {
                Ok(value) => value,
                Err((409, _)) => return Ok((409, doc.snapshot, false)),
                Err(error) => return Err(error),
            }
        } else {
            if entry.map(|entry| &entry.version) != change.expected.as_ref() { return Ok((409, doc.snapshot, false)); }
            change.value
        };
        if !reference.is_some_and(|current| same_annotation(&key, current, &value)) { updates.push((key, value)); }
    }
    if updates.is_empty() { return Ok((200, doc.snapshot, false)); }
    for (key, value) in updates {
        if !validate(&key, &value) { return Err((400, "岗位修改合并后超出容量".into())); }
        doc.snapshot.entries.insert(key, Entry { version: batch.id.clone(), value });
    }
    doc.snapshot.revision = doc.snapshot.revision.checked_add(1).ok_or((500, "共享版本超出范围".into()))?;
    doc.recent.push(batch.id);
    if doc.recent.len() > 256 {
        doc.recent.remove(0);
    }
    if doc.snapshot.entries.len() > 20000 || serde_json::to_vec(&doc).map_err(|e| (500, e.to_string()))?.len() > 8 * 1024 * 1024 {
        return Err((413, "共享副本超过容量限制".into()));
    }
    write_json(file, &doc).map_err(|error| (500, error))?;
    Ok((200, doc.snapshot, true))
}

pub struct ApprovalSubmission {
    pub id: String,
    pub changes: BTreeMap<String, Value>,
    pub anonymous_submitter: Option<String>,
    pub before: BTreeMap<String, Value>,
    pub reference: BTreeMap<String, Value>,
}

/// 仅校验并取出提交的标注，供审批入队复用（不写盘）。
pub fn parse(body: &[u8]) -> Result<ApprovalSubmission, ApiError> {
    if body.len() > 2 * 1024 * 1024 {
        return Err((413, "单次共享修改超过 2 MiB".into()));
    }
    let batch: Batch = serde_json::from_slice(body).map_err(|_| (400, "共享标注格式无效".into()))?;
    if !valid_id(&batch.id) || batch.changes.is_empty() || batch.changes.len() > 2000
        || batch.changes.iter().any(|(key, change)| {
            change.expected.as_deref().is_some_and(|id| !valid_id(id)) || !validate(key, &change.value)
                || change.before.as_ref().is_some_and(|value| !validate(key, value))
                || change.reference.as_ref().is_some_and(|value| !validate(key, value))
        })
    {
        return Err((400, "共享标注的日期、班组或内容无效".into()));
    }
    let before = batch.changes.iter().filter_map(|(key, change)| change.before.clone().map(|value| (key.clone(), value))).collect();
    let reference = batch.changes.iter().filter_map(|(key, change)| change.reference.clone().map(|value| (key.clone(), value))).collect();
    Ok(ApprovalSubmission {
        id: batch.id,
        changes: batch.changes.into_iter().map(|(key, change)| (key, change.value)).collect(),
        anonymous_submitter: batch.anonymous_submitter
            .and_then(|id| uuid::Uuid::parse_str(&id).ok())
            .map(|id| id.to_string()),
        before,
        reference,
    })
}

/// 管理员批复后写入：不做 expected 校验（审批即覆盖），其余校验与容量限制沿用 save。
/// 不能复用 save：save 把 expected=None 视为「该字段尚不存在」，审批已有标注会被判为冲突。
/// 即使全部驳回也要写一条批复结果：提交者靠它得知修改已被驳回并撤回本地改动。
pub fn apply(
    file: &Path,
    id: &str,
    accepted: &[(String, Value)],
    mut decision: Decision,
) -> Result<(u16, Snapshot, bool), ApiError> {
    if !valid_id(id) || accepted.len() > 2000 || accepted.iter().any(|(key, value)| !validate(key, value)) {
        return Err((400, "共享标注的日期、班组或内容无效".into()));
    }
    let mut doc = load(file)?;
    for (key, value) in accepted {
        doc.snapshot.entries.insert(key.clone(), Entry { version: id.to_owned(), value: value.clone() });
    }
    doc.snapshot.revision = doc.snapshot.revision.checked_add(1).ok_or((500, "共享版本超出范围".into()))?;
    // 同一审批单可能分多次批复，用版本号区分，避免客户端把后续批复当成已处理。
    decision.version = format!("{}-{}", id, doc.snapshot.revision);
    doc.snapshot.decisions.push(decision);
    if doc.snapshot.decisions.len() > 128 {
        doc.snapshot.decisions.remove(0);
    }
    doc.recent.push(id.to_owned());
    if doc.recent.len() > 256 {
        doc.recent.remove(0);
    }
    if doc.snapshot.entries.len() > 20000
        || serde_json::to_vec(&doc).map_err(|e| (500, e.to_string()))?.len() > 8 * 1024 * 1024
    {
        return Err((413, "共享副本超过容量限制".into()));
    }
    write_json(file, &doc).map_err(|error| (500, error))?;
    Ok((200, doc.snapshot, true))
}
