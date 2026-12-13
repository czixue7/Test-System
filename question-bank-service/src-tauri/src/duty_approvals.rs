use crate::model::{now, read_json, valid_id, write_json};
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anonymous_submitter: Option<String>,
    pub resource_id: String,
    pub relative: String,
    /// 提交后的值。新版记录 before，用于识别本次操作涉及的字段。
    pub changes: BTreeMap<String, Value>,
    pub before: BTreeMap<String, Value>,
    pub reference: BTreeMap<String, Value>,
    pub adjusted: bool,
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
            anonymous_submitter: None,
            resource_id: String::new(),
            relative: String::new(),
            changes: BTreeMap::new(),
            before: BTreeMap::new(),
            reference: BTreeMap::new(),
            adjusted: false,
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
    pub completed_without_review: Vec<String>,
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
    match std::fs::metadata(&path) {
        Ok(_) => read_json(&path).map_err(|error| (500, error)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Approvals { version: 1, ..Default::default() }),
        Err(error) => Err((500, error.to_string())),
    }
}

fn save(data_dir: &Path, key: &str, approvals: &Approvals) -> Result<(), ApiError> {
    write_json(&file(data_dir, key), approvals).map_err(|error| (500, error))
}

fn same_submitter(a: &Approval, b: &Approval) -> bool {
    if !a.account.is_empty() { return a.account == b.account; }
    b.account.is_empty() && a.anonymous_submitter.is_some() && a.anonymous_submitter == b.anonymous_submitter
}

/// 同一人连续编辑一个岗位时，只保留该岗位从原值到最终值的变更。
fn fold_role_chain(approval: &mut Approval, queued: &mut [Approval]) -> bool {
    use crate::duty_shared::{changed_role_fields, replace_role_fields, role_fields, same_annotation};
    let role_keys = approval.changes.keys().filter(|key| key.starts_with("role/"))
        .cloned().collect::<Vec<_>>();
    let mut changed = false;
    for key in role_keys {
        let Some(mut origin) = approval.before.get(&key).filter(|value| value.is_object()).cloned()
            else { continue; };
        let after = &approval.changes[&key];
        if !after.is_object() { continue; }
        let mut folded = false;
        for field in changed_role_fields(&origin, after) {
            for prior in queued.iter_mut().rev().filter(|prior| same_submitter(approval, prior)) {
                let Some(prior_after) = prior.changes.get(&key) else { continue; };
                let Some(prior_before) = prior.before.get(&key).filter(|value| value.is_object())
                    else { break; };
                if !prior_after.is_object() { break; }
                let old = role_fields(prior_before);
                let new = role_fields(prior_after);
                if old.get(&field) == new.get(&field) { continue; }
                if new.get(&field) != role_fields(&origin).get(&field) { break; }

                let field = std::slice::from_ref(&field);
                origin = replace_role_fields(&origin, prior_before, field);
                let remaining = replace_role_fields(prior_after, prior_before, field);
                if same_annotation(&key, prior_before, &remaining) {
                    prior.changes.remove(&key);
                } else {
                    prior.changes.insert(key.clone(), remaining);
                }
                prior.adjusted = true;
                folded = true;
            }
        }
        if folded {
            if same_annotation(&key, &origin, after) {
                approval.changes.remove(&key);
            }
            approval.before.insert(key, origin);
            approval.adjusted = true;
            changed = true;
        }
    }
    changed
}

fn prune_reverted(approval: &mut Approval, queued: &mut [Approval], snapshot: &crate::duty_shared::Snapshot) -> bool {
    use crate::duty_shared::{changed_role_fields, replace_role_fields, role_fields, same_annotation};
    let keys = approval.changes.keys().cloned().collect::<Vec<_>>();
    let mut changed = false;
    for key in keys {
        let value = &approval.changes[&key];
        let Some(live) = snapshot.entries.get(&key).map(|entry| &entry.value)
            .or_else(|| approval.reference.get(&key)) else { continue; };
        let whole = same_annotation(&key, value, live);
        let before = approval.before.get(&key);
        let mut reverted = vec![];
        if let Some(before) = before.filter(|before| key.starts_with("role/") && before.is_object() && value.is_object() && live.is_object()) {
            let live_fields = role_fields(live);
            let after_fields = role_fields(value);
            reverted = changed_role_fields(before, value).into_iter()
                .filter(|field| live_fields.get(field) == after_fields.get(field)).collect();
        }
        // 旧版只提交整行。只有同一身份且整行明确恢复时，才从先前的操作推导撤回字段。
        let restore_legacy_row = whole && before.is_none();
        if !whole && reverted.is_empty() { continue; }
        changed = true;
        for prior in queued.iter_mut().filter(|prior| same_submitter(approval, prior)) {
            let old = prior.before.get(&key).or_else(|| prior.reference.get(&key)).unwrap_or(live);
            let Some(new) = prior.changes.get_mut(&key) else { continue; };
            if key.starts_with("role/") && old.is_object() && new.is_object() && value.is_object() {
                let touched = changed_role_fields(old, new);
                let unchanged = role_fields(live);
                let original = role_fields(old);
                let fields = touched.into_iter().filter(|field| {
                    (restore_legacy_row || reverted.contains(field)) && original.get(field) == unchanged.get(field)
                }).collect::<Vec<_>>();
                if fields.is_empty() { continue; }
                *new = replace_role_fields(new, old, &fields);
                if same_annotation(&key, old, new) { prior.changes.remove(&key); }
                prior.adjusted = true;
            } else if whole {
                prior.changes.remove(&key);
                prior.adjusted = true;
            }
        }
        if whole {
            approval.changes.remove(&key);
        } else if let Some(before) = before {
            let remainder = replace_role_fields(value, before, &reverted);
            if same_annotation(&key, &remainder, before) { approval.changes.remove(&key); }
            else { approval.changes.insert(key, remainder); approval.adjusted = true; }
        }
    }
    changed
}

fn prune_duplicates(approval: &mut Approval, queued: &[Approval], snapshot: &crate::duty_shared::Snapshot) {
    use crate::duty_shared::{changed_role_fields, replace_role_fields, role_fields, same_annotation};
    let keys = approval.changes.keys().cloned().collect::<Vec<_>>();
    for key in keys {
        let value = &approval.changes[&key];
        let earlier = || queued.iter().rev().filter(|item| same_submitter(approval, item))
            .filter_map(|item| item.changes.get(&key).map(|value| (item, value)));
        if let Some(before) = approval.before.get(&key)
            .filter(|before| key.starts_with("role/") && before.is_object() && value.is_object())
        {
            let fields = role_fields(value);
            let duplicates = changed_role_fields(before, value).into_iter().filter(|field| {
                // 查最后一次触及这个岗位的操作，保留中间另有改动的真实操作顺序。
                earlier().find_map(|(item, proposed)| {
                    let original = item.before.get(&key).or_else(|| snapshot.entries.get(&key).map(|entry| &entry.value));
                    if original.is_some_and(|original|
                        original.is_object() && proposed.is_object()
                            && !changed_role_fields(original, proposed).contains(field))
                    {
                        return None;
                    }
                    Some(role_fields(proposed).get(field) == fields.get(field))
                }).unwrap_or(false)
            }).collect::<Vec<_>>();
            if duplicates.is_empty() { continue; }
            let rest = replace_role_fields(value, before, &duplicates);
            if same_annotation(&key, &rest, before) { approval.changes.remove(&key); }
            else { approval.changes.insert(key, rest); approval.adjusted = true; }
        } else {
            let duplicate = earlier().next().is_some_and(|(_, pending)| same_annotation(&key, value, pending));
            if duplicate { approval.changes.remove(&key); }
        }
    }
}

fn remember_completed(approvals: &mut Approvals, batch_id: String) {
    if !approvals.completed_without_review.contains(&batch_id) {
        approvals.completed_without_review.push(batch_id);
        if approvals.completed_without_review.len() > 256 { approvals.completed_without_review.remove(0); }
    }
}

pub fn reconcile_reverts(
    data_dir: &Path,
    item: &Approval,
    snapshot: &crate::duty_shared::Snapshot,
) -> Result<BTreeMap<String, Approval>, ApiError> {
    let key = key(&item.resource_id, &item.relative);
    let mut queue = load(data_dir, &key)?;
    let mut effective = Vec::new();
    let mut changed = false;
    for mut entry in std::mem::take(&mut queue.items) {
        changed |= fold_role_chain(&mut entry, &mut effective);
        changed |= prune_reverted(&mut entry, &mut effective, snapshot);
        effective.push(entry);
    }
    for entry in effective {
        if entry.changes.is_empty() {
            remember_completed(&mut queue, entry.batch_id);
            changed = true;
        } else {
            queue.items.push(entry);
        }
    }
    if changed { save(data_dir, &key, &queue)?; }
    Ok(queue.items.into_iter().map(|entry| (entry.id.clone(), entry)).collect())
}

/// 保存本次操作，已回到当前值的操作不进入待审。
pub fn add(data_dir: &Path, mut approval: Approval, snapshot: &crate::duty_shared::Snapshot) -> Result<Option<Approval>, ApiError> {
    let key = key(&approval.resource_id, &approval.relative);
    let mut approvals = load(data_dir, &key)?;
    if let Some(existing) = approvals.items.iter().find(|item| item.batch_id == approval.batch_id) {
        return Ok(Some(existing.clone()));
    }
    if approvals.completed_without_review.contains(&approval.batch_id) { return Ok(None); }
    fold_role_chain(&mut approval, &mut approvals.items);
    prune_reverted(&mut approval, &mut approvals.items, snapshot);
    let cancelled = approvals.items.iter().filter(|item| item.changes.is_empty())
        .map(|item| item.batch_id.clone()).collect::<Vec<_>>();
    approvals.items.retain(|item| !item.changes.is_empty());
    for id in cancelled { remember_completed(&mut approvals, id); }
    prune_duplicates(&mut approval, &approvals.items, snapshot);
    if approval.changes.is_empty() {
        remember_completed(&mut approvals, approval.batch_id);
        save(data_dir, &key, &approvals)?;
        return Ok(None);
    }
    if approval.id.is_empty() {
        approval.id = uuid::Uuid::new_v4().to_string();
    }
    approval.created_at = now();
    approvals.version = 1;
    approvals.items.push(approval.clone());
    save(data_dir, &key, &approvals)?;
    Ok(Some(approval))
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubmissionRef {
    id: String,
    batch_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusRequest {
    resource_id: String,
    relative: String,
    submissions: Vec<SubmissionRef>,
}

/// Only return status and revised contents for matching receipts.
pub fn pending_status(
    data_dir: &Path,
    body: &[u8],
    filter: impl FnOnce(Vec<Approval>) -> Result<Vec<Approval>, ApiError>,
) -> Result<Value, ApiError> {
    let query: StatusRequest =
        serde_json::from_slice(body).map_err(|_| (400, "审批状态请求格式无效".into()))?;
    if !valid_id(&query.resource_id)
        || query.relative.len() > 4096
        || query.relative.split('/').any(|part| part.is_empty() || matches!(part, "." | "..") || part.contains('\\'))
        || query.submissions.is_empty()
        || query.submissions.len() > 200
        || query.submissions.iter().any(|submission|
            uuid::Uuid::parse_str(&submission.id).is_err() || !valid_id(&submission.batch_id))
    {
        return Err((400, "审批状态请求无效".into()));
    }
    let requested: BTreeMap<_, _> = query.submissions.iter()
        .map(|submission| (submission.id.as_str(), submission.batch_id.as_str()))
        .collect();
    let queue = load(data_dir, &key(&query.resource_id, &query.relative))?;
    let matching = filter(queue.items.into_iter().filter(|approval|
        requested.get(approval.id.as_str()).copied() == Some(approval.batch_id.as_str())
    ).collect::<Vec<_>>())?;
    let ids = matching.iter().map(|approval| &approval.id).collect::<Vec<_>>();
    let updated = matching.iter().filter(|approval| approval.adjusted)
        .map(|approval| (&approval.id, &approval.changes)).collect::<BTreeMap<_, _>>();
    let before = matching.iter().filter(|approval| approval.adjusted && !approval.before.is_empty())
        .map(|approval| (&approval.id, &approval.before)).collect::<BTreeMap<_, _>>();
    let mut status = serde_json::json!({"activeIds": ids});
    if !updated.is_empty() { status["adjusted"] = serde_json::json!(updated); }
    if !before.is_empty() { status["adjustedBefore"] = serde_json::json!(before); }
    Ok(status)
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

/// 管理员只处理了部分条目时，把剩余条目留在队列里，提交者无需重新提交。
pub fn keep_remaining(data_dir: &Path, approval: &Approval, remaining: BTreeMap<String, Value>) -> Result<(), ApiError> {
    let key = key(&approval.resource_id, &approval.relative);
    let mut approvals = load(data_dir, &key)?;
    for item in approvals.items.iter_mut().filter(|item| item.id == approval.id) {
        item.changes = remaining.clone();
        item.adjusted = true;
    }
    approvals.version = 1;
    save(data_dir, &key, &approvals)
}

pub fn retire_unchanged(data_dir: &Path, approval: &Approval) -> Result<(), ApiError> {
    let key = key(&approval.resource_id, &approval.relative);
    let mut approvals = load(data_dir, &key)?;
    approvals.items.retain(|item| item.id != approval.id);
    remember_completed(&mut approvals, approval.batch_id.clone());
    save(data_dir, &key, &approvals)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::duty_shared::{Entry, Snapshot};
    use serde_json::json;

    #[test]
    fn reverting_a_role_clears_both_operations_but_keeps_other_fields_and_users() {
        let key = "role/2026-12-05/C/white".to_owned();
        let role = |report: &str, cleaning: &str| json!({"posts": [
            {"name": "report", "person": report}, {"name": "cleaning", "person": cleaning}
        ]});
        let base = role("A", "C");
        let snapshot = Snapshot {
            entries: BTreeMap::from([(key.clone(), Entry { version: "live".into(), value: base.clone() })]),
            ..Default::default()
        };
        let submission = |account: &str, value: Value| Approval {
            account: account.into(), changes: BTreeMap::from([(key.clone(), value)]), ..Default::default()
        };
        let mut waiting = [
            submission("same", role("B", "D")),
            submission("same", role("B", "C")),
            submission("other", role("B", "C")),
        ];
        let mut undo = submission("same", base);
        undo.before.insert(key.clone(), role("B", "C"));
        assert!(prune_reverted(&mut undo, &mut waiting, &snapshot));
        assert!(undo.changes.is_empty());
        assert!(crate::duty_shared::same_annotation(&key, &waiting[0].changes[&key], &role("A", "D")));
        assert!(waiting[1].changes.is_empty());
        assert_eq!(waiting[2].changes[&key], role("B", "C"));
    }

    #[test]
    fn only_the_linked_field_is_folded_when_returning_to_the_start() {
        let key = "role/2026-12-05/C/white".to_owned();
        let role = |report: &str, cleaning: &str| json!({"posts": [
            {"name": "report", "person": report}, {"name": "cleaning", "person": cleaning}
        ]});
        let change = |account: &str, before: Value, after: Value| Approval {
            account: account.into(),
            before: BTreeMap::from([(key.clone(), before)]),
            changes: BTreeMap::from([(key.clone(), after)]),
            ..Default::default()
        };
        let mut queued = [
            change("same", role("A", "X"), role("B", "Y")),
            change("other", role("A", "X"), role("B", "X")),
        ];
        let mut second = change("same", role("B", "Y"), role("C", "Y"));
        assert!(fold_role_chain(&mut second, &mut queued));
        assert_eq!(crate::duty_shared::changed_role_fields(&queued[0].before[&key], &queued[0].changes[&key]), vec!["post/cleaning"]);
        assert_eq!(queued[1].changes[&key], role("B", "X"));
        let mut undo = change("same", role("C", "Y"), role("A", "Y"));
        assert!(fold_role_chain(&mut undo, std::slice::from_mut(&mut second)));
        assert!(undo.changes.is_empty());
        assert!(second.changes.is_empty());
    }
}
