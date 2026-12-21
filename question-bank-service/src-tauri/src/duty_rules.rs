//! 值班规则侧车文件：与排班表放在一起的 `.{文件名}.rules.json`。
//! 只保存标签、巡检区域、演练、名单和循环顺序，不改动 Excel 本身。

use crate::model::{read_json, write_json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, io::ErrorKind, path::{Path, PathBuf}};

pub type ApiError = (u16, String);

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Document {
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub rules: Value,
    #[serde(default, rename = "updatedAt")]
    pub updated_at: u64,
    // 旧文件只有一份已生效规则。第一次保存草稿时冻结该版本。
    #[serde(default)]
    published: Option<Value>,
    // 被新发布版本替换下来的历史发布快照，按时间顺序保存，用于撤回发布。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    history: Vec<Value>,
}

#[derive(Deserialize)]
struct Submission {
    #[serde(default, rename = "expectedRevision")]
    expected_revision: Option<u64>,
    rules: Value,
}

fn text(value: &Value, max: usize) -> bool {
    value.as_str().is_some_and(|s| !s.trim().is_empty() && s.len() <= max)
}

fn optional_text(value: &Value, max: usize) -> bool {
    value.is_null() || value.as_str().is_some_and(|s| s.len() <= max)
}

fn date_key(value: &Value) -> bool {
    // 允许留空：新建规则时还没确定起始日期，不应因此拒绝保存。
    value.as_str().is_some_and(|date| date.is_empty() || (date.len() == 10
        && date.bytes().enumerate().all(|(index, byte)|
            if index == 4 || index == 7 { byte == b'-' } else { byte.is_ascii_digit() })))
}

fn items(value: &Value, max: usize) -> Option<&Vec<Value>> {
    value.as_array().filter(|list| list.len() <= max)
}

fn weight(value: &Value) -> bool {
    value.is_null() || value.as_f64().is_some_and(|n| (0.0..=10_000.0).contains(&n))
}

fn zone_list(value: &Value) -> bool {
    let Some(zones) = items(value, 512) else { return false; };
    if !zones.iter().all(|zone|
        text(&zone["id"], 100) && zone["id"].as_str().is_some_and(crate::model::valid_id)
        && text(&zone["name"], 200) && optional_text(&zone["parentId"], 100) && weight(&zone["weight"]))
    {
        return false;
    }
    // 上级必须存在且不能成环：环形区域树会让「最末层区域」变空，巡检标签就无法再关联区域。
    let mut parents: BTreeMap<&str, Option<&str>> = BTreeMap::new();
    for zone in zones {
        let id = zone["id"].as_str().unwrap_or_default();
        if parents.insert(id, zone["parentId"].as_str()).is_some() {
            return false;
        }
    }
    for (id, parent) in &parents {
        let Some(parent) = parent else { continue; };
        if parent == id || !parents.contains_key(parent) {
            return false;
        }
        let mut cursor = Some(*parent);
        let mut steps = 0;
        while let Some(current) = cursor {
            steps += 1;
            if steps > 512 || current == *id {
                return false;
            }
            cursor = *parents.get(current).unwrap_or(&None);
        }
    }
    true
}

fn tag_list(value: &Value, zones: &Value) -> bool {
    // 标签只能关联已存在的区域，避免保存出悬空 zoneId 让展示聚合彻底失效。
    let Some(known) = items(zones, 512).map(|list|
        list.iter().filter_map(|zone| zone["id"].as_str()).collect::<std::collections::BTreeSet<_>>())
    else {
        return false;
    };
    items(value, 256).is_some_and(|tags| tags.iter().all(|tag|
        text(&tag["id"], 100) && tag["id"].as_str().is_some_and(crate::model::valid_id)
        && text(&tag["name"], 200)
        && matches!(tag["kind"].as_str(), Some("patrol" | "cleaning" | "report" | "rest"))
        && optional_text(&tag["zoneId"], 100)
        && tag["zoneId"].as_str().is_none_or(|id| known.contains(id))))
}

fn string_list(value: &Value, max: usize) -> bool {
    items(value, max).is_some_and(|list| list.iter().all(|item| optional_text(item, 256)))
}

fn validate(rules: &Value) -> bool {
    if !rules.is_object() { return false; }
    if !rules["schema"].is_null() && rules["schema"].as_u64() != Some(1) { return false; }
    if !zone_list(&rules["zones"]) { return false; }
    let mut library = BTreeMap::new();
    if !rules["tagLibrary"].is_null() {
        let Some(entries) = items(&rules["tagLibrary"], 512) else { return false; };
        for entry in entries {
            let Some(id) = entry["id"].as_str() else { return false; };
            if !crate::model::valid_id(id) || !text(&entry["name"], 200)
                || !matches!(entry["kind"].as_str(), Some("cleaning" | "report" | "rest"))
                || library.insert(id, entry).is_some() { return false; }
        }
    }
    let shifts = &rules["shifts"];
    for side in ["white", "night"] {
        let Some(tags) = items(&shifts[side], 256) else { return false; };
        for tag in tags {
            if tag["tagId"].is_null() { continue; }
            let Some(entry) = tag["tagId"].as_str().and_then(|id| library.get(id)) else { return false; };
            if tag["kind"] != entry["kind"] || tag["name"] != entry["name"] || !tag["zoneId"].is_null() {
                return false;
            }
        }
    }
    if !shifts.is_object() || !tag_list(&shifts["white"], &rules["zones"]) || !tag_list(&shifts["night"], &rules["zones"]) { return false; }
    if !items(&rules["drills"], 512).is_some_and(|drills| drills.iter().all(|drill|
        text(&drill["name"], 4000)
        && (drill["week"].is_null() || drill["week"].as_f64().is_some())
        && optional_text(&drill["scene"], 4000) && optional_text(&drill["major"], 4000)))
    {
        return false;
    }
    if !items(&rules["roster"], 64).is_some_and(|groups| groups.iter().all(|group|
        optional_text(&group["group"], 40) && optional_text(&group["leader"], 256)
        && string_list(&group["members"], 256)))
    {
        return false;
    }
    let rotation = &rules["rotation"];
    if !(rotation["assignees"].is_null() || (rotation["assignees"].is_object()
        && ["white", "night"].iter().all(|side| rotation["assignees"][side].is_object()
            && rotation["assignees"][side].as_object().is_some_and(|map| map.len() <= 256
                && map.iter().all(|(name, list)| !name.trim().is_empty() && name.len() <= 200 && string_list(list, 256))))))
    {
        return false;
    }
    rotation.is_object() && date_key(&rotation["anchorDate"])
        && string_list(&rotation["groupOrder"], 64)
        && (rotation["patrolGroups"].is_null() || string_list(&rotation["patrolGroups"], 64))
        && rotation["leaders"].is_object() && string_list(&rotation["leaders"]["white"], 256)
        && string_list(&rotation["leaders"]["night"], 256)
        && rotation["posts"].is_object() && string_list(&rotation["posts"]["white"], 256)
        && string_list(&rotation["posts"]["night"], 256)
}

fn regular_file(path: &Path) -> Result<bool, ApiError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_file() => Ok(true),
        Ok(_) => Err((500, "值班规则路径必须是普通文件".into())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err((500, error.to_string())),
    }
}

/// 侧车文件名固定为 `.{工作簿文件名}.rules.json`，与共享标注的命名规则一致。
pub fn document(workbook: &Path) -> Result<PathBuf, ApiError> {
    let filename = workbook.file_name().ok_or((404, "找不到发布排班表".into()))?;
    let mut sidecar = std::ffi::OsString::from(".");
    sidecar.push(filename);
    sidecar.push(".rules.json");
    let document = workbook.with_file_name(sidecar);
    regular_file(&document.with_extension("tmp"))?;
    regular_file(&document)?;
    Ok(document)
}

fn load(file: &Path) -> Result<Document, ApiError> {
    if !file.exists() { return Ok(Document::default()); }
    match read_json::<Document>(file) {
        Ok(doc) => Ok(doc),
        Err(_) => {
            // 侧车文件损坏时先备份再按空规则继续，否则 GET/PUT 都会 500，只能手工删文件才能恢复。
            let mut name = file.file_name().map(|n| n.to_os_string()).ok_or((500, "值班规则路径无效".into()))?;
            name.push(".bad");
            fs::rename(file, file.with_file_name(name))
                .map_err(|error| (500, format!("值班规则文件已损坏且无法备份：{error}")))?;
            Ok(Document::default())
        }
    }
}

fn snapshot(doc: &Document) -> Value {
    json!({"revision":doc.revision,"rules":doc.rules,"updatedAt":doc.updated_at})
}

const HISTORY_LIMIT: usize = 50;

fn trim_history(history: &mut Vec<Value>) {
    if history.len() > HISTORY_LIMIT {
        let remove = history.len() - HISTORY_LIMIT;
        history.drain(0..remove);
    }
}

fn version_entry(snapshot: &Value, current: bool) -> Value {
    let rules = &snapshot["rules"];
    let count = |value: &Value| value.as_array().map(|items| items.len()).unwrap_or(0);
    json!({
        "revision": snapshot["revision"].as_u64().unwrap_or(0),
        "updatedAt": snapshot["updatedAt"].as_u64().unwrap_or(0),
        "current": current,
        "summary": {
            "zones": count(&rules["zones"]),
            "white": count(&rules["shifts"]["white"]),
            "night": count(&rules["shifts"]["night"]),
            "drills": count(&rules["drills"]),
            "roster": count(&rules["roster"]),
        },
    })
}

pub fn versions(file: &Path) -> Result<Value, ApiError> {
    let doc = load(file)?;
    let mut list = Vec::new();
    if let Some(current) = doc.published.as_ref() {
        list.push(version_entry(current, true));
    }
    for snapshot in doc.history.iter().rev() {
        list.push(version_entry(snapshot, false));
    }
    let published_revision = doc.published.as_ref()
        .and_then(|item| item["revision"].as_u64())
        .unwrap_or(doc.revision);
    Ok(json!({
        "revision": doc.revision,
        "publishedRevision": published_revision,
        "versions": list,
    }))
}

pub fn rollback(file: &Path, body: &[u8]) -> Result<Value, ApiError> {
    let input: Value = serde_json::from_slice(body).map_err(|_| (400, "撤回请求无效".into()))?;
    let target_revision = input["targetRevision"].as_u64().ok_or((400, "请指定要撤回到的版本".into()))?;
    let mut doc = load(file)?;
    let Some(current) = doc.published.clone() else {
        return Err((409, "当前还没有已发布版本".into()));
    };
    let current_revision = current["revision"].as_u64();
    if current_revision == Some(target_revision) {
        return Err((400, "当前已是该发布版本".into()));
    }
    let Some(index) = doc.history.iter().position(|item| item["revision"].as_u64() == Some(target_revision)) else {
        return Err((404, "找不到该发布版本".into()));
    };
    let target = doc.history.remove(index);
    if !validate(&target["rules"]) { return Err((400, "该历史版本规则无效".into())); }
    if let Some(revision) = current_revision {
        if !doc.history.iter().any(|item| item["revision"].as_u64() == Some(revision)) {
            doc.history.push(current);
        }
    }
    trim_history(&mut doc.history);
    doc.published = Some(target.clone());
    doc.rules = target["rules"].clone();
    // 撤回也会更新草稿内容，因此递增草稿版本，避免旧草稿覆盖。
    doc.revision = doc.revision.checked_add(1).ok_or((500, "值班规则版本超出范围".into()))?;
    doc.updated_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    write_json(file, &doc).map_err(|error| (500, error))?;
    Ok(json!({
        "revision": doc.revision,
        "publishedRevision": target_revision,
        "rules": doc.rules,
        "updatedAt": doc.updated_at,
    }))
}

pub fn read(file: &Path) -> Result<Value, ApiError> {
    let doc = load(file)?;
    Ok(doc.published.clone().unwrap_or_else(|| snapshot(&doc)))
}

pub fn draft(file: &Path) -> Result<Value, ApiError> {
    let doc = load(file)?;
    let mut value = snapshot(&doc);
    value["publishedRevision"] = doc.published.as_ref()
        .map(|item| item["revision"].clone()).unwrap_or(json!(doc.revision));
    Ok(value)
}

pub fn publish(file: &Path, body: &[u8]) -> Result<Value, ApiError> {
    let input: Value = serde_json::from_slice(body).map_err(|_| (400, "发布请求无效".into()))?;
    let mut doc = load(file)?;
    if input["expectedRevision"].as_u64() != Some(doc.revision) || doc.revision == 0 {
        return Err((409, "草稿版本已变化，请重新载入确认后发布".into()));
    }
    if !validate(&doc.rules) { return Err((400, "请检查规则后再发布".into())); }
    if let Some(previous) = doc.published.take() {
        if previous["revision"].as_u64() != Some(doc.revision) {
            doc.history.push(previous);
            trim_history(&mut doc.history);
        }
    }
    let mut value = snapshot(&doc);
    value["published"] = json!(true);
    value["updatedAt"] = json!(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0));
    doc.published = Some(value.clone());
    write_json(file, &doc).map_err(|error| (500, error))?;
    Ok(value)
}

pub fn save(file: &Path, body: &[u8]) -> Result<(u16, Value), ApiError> {
    if body.len() > 1024 * 1024 {
        return Err((413, "值班规则超过 1 MiB".into()));
    }
    let input: Submission = serde_json::from_slice(body).map_err(|_| (400, "值班规则格式无效".into()))?;
    if !validate(&input.rules) {
        return Err((400, "值班规则的标签、区域或循环顺序无效".into()));
    }
    let mut doc = load(file)?;
    if input.expected_revision != Some(doc.revision) {
        return Err((409, "值班规则已被其他管理员修改，请刷新后重试".into()));
    }
    if doc.published.is_none() { doc.published = Some(snapshot(&doc)); }
    doc.revision = doc.revision.checked_add(1).ok_or((500, "值班规则版本超出范围".into()))?;
    doc.rules = input.rules;
    doc.updated_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    write_json(file, &doc).map_err(|error| (500, error))?;
    Ok((200, json!({"revision": doc.revision, "rules": doc.rules, "updatedAt": doc.updated_at})))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(zones: Value, white: Value) -> Value {
        json!({
            "schema": 1, "zones": zones,
            "shifts": {"white": white, "night": []},
            "drills": [], "roster": [],
            "rotation": {
                "anchorDate": "", "groupOrder": [],
                "leaders": {"white": [], "night": []}, "posts": {"white": [], "night": []}
            }
        })
    }

    #[test]
    fn library_references_must_match_saved_tags() {
        let mut draft = rules(json!([]), json!([{"id":"a","tagId":"job","name":"report","kind":"report"}]));
        assert!(!validate(&draft));
        draft["tagLibrary"] = json!([{"id":"job","name":"report","kind":"report"}]);
        assert!(validate(&draft));
        draft["tagLibrary"][0]["name"] = json!("changed");
        assert!(!validate(&draft));
    }

    #[test]
    fn a_cyclic_zone_tree_is_rejected() {
        // A→B→A 会让「最末层区域」变空，巡检标签再也关联不到区域，必须在保存时就拒掉。
        let cyclic = rules(json!([
            {"id": "a", "name": "A", "parentId": "b"},
            {"id": "b", "name": "B", "parentId": "a"}
        ]), json!([]));
        assert!(!validate(&cyclic));
        let self_parent = rules(json!([{"id": "a", "name": "A", "parentId": "a"}]), json!([]));
        assert!(!validate(&self_parent));
        let ok = rules(json!([
            {"id": "a", "name": "A"},
            {"id": "b", "name": "B", "parentId": "a", "weight": 3}
        ]), json!([]));
        assert!(validate(&ok));
    }

    #[test]
    fn a_tag_pointing_at_a_missing_zone_is_rejected() {
        let dangling = rules(
            json!([{"id": "a", "name": "A"}]),
            json!([{"id": "t1", "name": "巡检", "kind": "patrol", "zoneId": "gone"}]),
        );
        assert!(!validate(&dangling));
        let ok = rules(
            json!([{"id": "a", "name": "A"}]),
            json!([{"id": "t1", "name": "巡检", "kind": "patrol", "zoneId": "a"}]),
        );
        assert!(validate(&ok));
    }

    #[test]
    fn rules_roundtrip_preserves_workbook_and_rejects_stale_revision() {
        let dir = std::env::temp_dir().join(format!("duty-rules-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let workbook = dir.join("排班表.json");
        fs::write(&workbook, b"{}").unwrap();
        let file = document(&workbook).unwrap();
        let draft = rules(json!([{"id":"a","name":"一层","weight":2.5}]),
            json!([{"id":"p","name":"巡检","kind":"patrol","zoneId":"a"}]));
        let body = json!({"rules":draft,"expectedRevision":0}).to_string();
        assert_eq!(save(&file, body.as_bytes()).unwrap().1["revision"], 1);
        assert_eq!(read(&file).unwrap()["revision"], 0);
        assert_eq!(super::draft(&file).unwrap()["rules"], draft);
        assert_eq!(publish(&file, br#"{"expectedRevision":0}"#).unwrap_err().0, 409);
        publish(&file, br#"{"expectedRevision":1}"#).unwrap();
        assert_eq!(read(&file).unwrap()["rules"], draft);
        let mut next = draft.clone();
        next["zones"][0]["weight"] = json!(7);
        save(&file, json!({"expectedRevision":1,"rules":next}).to_string().as_bytes()).unwrap();
        assert_eq!(read(&file).unwrap()["rules"], draft);
        assert_eq!(super::draft(&file).unwrap()["publishedRevision"], 1);
        publish(&file, br#"{"expectedRevision":2}"#).unwrap();
        assert_eq!(read(&file).unwrap()["rules"], next);
        assert_eq!(save(&file, body.as_bytes()).unwrap_err().0, 409);
        assert_eq!(fs::read(&workbook).unwrap(), b"{}");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn publish_history_can_rollback_and_forward() {
        let dir = std::env::temp_dir().join(format!("duty-rules-history-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let workbook = dir.join("排班表.json");
        fs::write(&workbook, b"{}").unwrap();
        let file = document(&workbook).unwrap();
        let first = rules(json!([{"id":"a","name":"一层","weight":2.5}]),
            json!([{"id":"p","name":"巡检","kind":"patrol","zoneId":"a"}]));
        let second = rules(json!([{"id":"a","name":"一层","weight":7}]),
            json!([{"id":"p","name":"巡检","kind":"patrol","zoneId":"a"}]));
        assert_eq!(save(&file, json!({"rules":first,"expectedRevision":0}).to_string().as_bytes()).unwrap().1["revision"], 1);
        publish(&file, br#"{"expectedRevision":1}"#).unwrap();
        assert_eq!(save(&file, json!({"rules":second,"expectedRevision":1}).to_string().as_bytes()).unwrap().1["revision"], 2);
        publish(&file, br#"{"expectedRevision":2}"#).unwrap();
        let listed = versions(&file).unwrap();
        assert_eq!(listed["publishedRevision"], 1 + 1);
        assert_eq!(listed["versions"].as_array().unwrap().iter().map(|item| item["revision"].as_u64().unwrap()).collect::<Vec<_>>(), vec![2, 1, 0]);
        assert_eq!(listed["versions"][0]["current"], true);
        assert_eq!(listed["versions"][1]["current"], false);
        assert_eq!(listed["versions"][0]["summary"]["zones"], 1);
        assert_eq!(read(&file).unwrap()["rules"], second);
        let rolled = rollback(&file, br#"{"targetRevision":1}"#).unwrap();
        assert_eq!(rolled["revision"], 3);
        assert_eq!(rolled["publishedRevision"], 1);
        assert_eq!(rolled["rules"], first);
        assert_eq!(read(&file).unwrap()["rules"], first);
        assert_eq!(super::draft(&file).unwrap()["publishedRevision"], 1);
        let listed = versions(&file).unwrap();
        assert_eq!(listed["versions"].as_array().unwrap().iter().map(|item| item["revision"].as_u64().unwrap()).collect::<Vec<_>>(), vec![1, 2, 0]);
        assert_eq!(rollback(&file, br#"{"targetRevision":2}"#).unwrap()["publishedRevision"], 2);
        assert_eq!(read(&file).unwrap()["rules"], second);
        assert_eq!(rollback(&file, br#"{"targetRevision":2}"#).unwrap_err().0, 400);
        assert_eq!(rollback(&file, br#"{"targetRevision":99}"#).unwrap_err().0, 404);
        assert_eq!(fs::read(&workbook).unwrap(), b"{}");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_corrupt_sidecar_is_backed_up_instead_of_breaking_both_verbs() {
        let dir = std::env::temp_dir().join(format!("duty-rules-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(".duty.xlsx.rules.json");
        fs::write(&file, b"{ not json").unwrap();
        // 损坏时按空规则返回，而不是 500 让 GET/PUT 全部不可用。
        assert_eq!(read(&file).unwrap()["revision"], json!(0));
        assert!(file.with_file_name(".duty.xlsx.rules.json.bad").exists());
        assert!(!file.exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
