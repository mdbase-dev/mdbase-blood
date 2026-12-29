//! Translate file metadata to and from the reference's typed variants.
//! Test inputs are synthetic. No file transfer or device verification.
use crate::collection::fixture_id;
use mdbn_core::{
    ids::{Hash, Uuid},
    intent::{
        AttachmentContentV1, AttachmentRefV1, BlobRef, ConflictDismiss, FileAttach, FileContent,
        FileDelete, FileInclusion, FileKind, FileMove, FilePut, MediaClass, Op,
        OrdinaryAttachmentContinuation, OrdinaryFileToRecord, RecordToUnindexedMarkdown,
        UnindexedMarkdownPut, UnindexedMarkdownToRecord,
    },
    plan::Effect,
    state::MemState,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn digest(x: &Value) -> Hash {
    Hash::parse(x.as_str().unwrap()).unwrap()
}
fn uint(x: &Value) -> u64 {
    x.as_u64().unwrap()
}
fn blob(x: &Value) -> BlobRef {
    BlobRef {
        plain_hash: digest(&x["revision"]),
        size: uint(&x["size"]),
        blob_id: digest(&x["blob_id"]).0,
        id_epoch: uint(&x["id_epoch"]),
        part_size: uint(&x["part_size"]),
    }
}
fn attachment(x: &Value) -> AttachmentContentV1 {
    let reference = AttachmentRefV1 {
        collection: Uuid::parse(x["collection"].as_str().unwrap()).unwrap(),
        key_epoch: uint(&x["key_epoch"]),
        attachment_id: digest(&x["attachment_id"]).0,
        manifest_cipher_hash: digest(&x["manifest_hash"]),
    };
    AttachmentContentV1 {
        reference,
        whole_plain_hash: digest(&x["revision"]),
        total_plain_bytes: uint(&x["size"]),
    }
}
fn content(x: &Value) -> FileContent {
    match x["kind"].as_str().unwrap() {
        "attachment_v1" => FileContent::AttachmentV1(attachment(x)),
        "blob" => FileContent::Blob(blob(x)),
        _ => panic!("unexpected content type"),
    }
}
pub fn descriptor(x: FileContent) -> Value {
    match x {
        FileContent::Blob(b) => {
            json!({"kind":"blob","revision":b.plain_hash.to_string(),"size":b.size,
            "blob_id":Hash(b.blob_id).to_hex(),"id_epoch":b.id_epoch,"part_size":b.part_size})
        }
        FileContent::AttachmentV1(a) => {
            json!({"kind":"attachment_v1","revision":a.whole_plain_hash.to_string(),
            "size":a.total_plain_bytes,"collection":a.reference.collection.to_string(),"key_epoch":a.reference.key_epoch,
            "attachment_id":Hash(a.reference.attachment_id).to_hex(),"manifest_hash":a.reference.manifest_cipher_hash.to_string()})
        }
    }
}
fn settings(x: &Value) -> FileInclusion {
    let include = x["include"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| match c.as_str().unwrap() {
            "image" => MediaClass::Image,
            "audio" => MediaClass::Audio,
            "video" => MediaClass::Video,
            "pdf" => MediaClass::Pdf,
            "other" => MediaClass::Other,
            _ => panic!("media class"),
        })
        .collect();
    let exclude = x["exclude"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    FileInclusion {
        include,
        exclude,
        max_size: x["max_size"].as_u64(),
    }
}
pub fn policy(s: &FileInclusion) -> Value {
    let include = s
        .include
        .iter()
        .map(|v| format!("{v:?}").to_lowercase())
        .collect::<Vec<_>>();
    json!({"include":include,"exclude":s.exclude,"max_size":s.max_size})
}
pub fn object(path: &str, kind: FileKind, content: FileContent) -> Value {
    let k = match kind {
        FileKind::Ordinary => "ordinary",
        FileKind::UnindexedOversizedMarkdown => "unindexed_markdown",
    };
    json!({"path":path,"kind":k,"content":descriptor(content)})
}
pub fn initialize(input: &Value, state: &mut MemState, names: &mut BTreeMap<Uuid, String>) {
    if !input["inclusion"].is_null() {
        state.apply_effect(&Effect::PutSettings(settings(&input["inclusion"])));
    }
    for field in ["file_tombstones", "objects"] {
        if let Some(entries) = input[field].as_object() {
            for (name, r) in entries {
                let id = fixture_id(name);
                names.insert(id, name.clone());
                let path = r["path"].as_str().unwrap().to_owned();
                let c = content(&r["content"]);
                let e = match (r["kind"].as_str().unwrap(), c) {
                    ("unindexed_markdown", _) => Effect::PutUnindexedMarkdown {
                        id,
                        path: path.clone(),
                        content: c,
                    },
                    (_, FileContent::Blob(blob)) => Effect::PutFile {
                        id,
                        path: path.clone(),
                        blob,
                    },
                    (_, FileContent::AttachmentV1(content)) => Effect::PutAttachmentFile {
                        id,
                        path: path.clone(),
                        content,
                        mtime: None,
                    },
                };
                state.apply_effect(&e);
                if field == "file_tombstones" {
                    state.apply_effect(&Effect::RemoveFile { id, path });
                }
            }
        }
    }
}

pub fn op(v: &Value, id: Uuid) -> Op {
    let path = v["path"].as_str().unwrap_or_default().to_owned();
    let opt_hash = |k: &str| v[k].as_str().map(|x| Hash::parse(x).unwrap());
    let if_revision = opt_hash("if_revision");
    let base = opt_hash("base");
    let c = &v["content"];
    let p = &v["prior"];
    let doc = v["document"].as_str().unwrap_or_default().to_owned();
    match v["op"].as_str().unwrap() {
        "file_put" => Op::FilePut(FilePut {
            id,
            path,
            blob: blob(c),
            if_revision,
            base,
        }),
        "file_attach" => Op::FileAttach(FileAttach {
            id,
            path,
            content: attachment(c),
            if_revision,
            base,
            mtime: v["mtime"].as_i64(),
        }),
        "ordinary_attachment_continuation" => {
            Op::OrdinaryAttachmentContinuation(OrdinaryAttachmentContinuation {
                id,
                path,
                prior: content(p),
                content: attachment(c),
            })
        }
        "unindexed_markdown_put" => Op::UnindexedMarkdownPut(UnindexedMarkdownPut {
            id,
            path,
            content: content(c),
            expected: (!v["expected"].is_null()).then(|| content(&v["expected"])),
        }),
        "record_to_unindexed_markdown" => {
            Op::RecordToUnindexedMarkdown(RecordToUnindexedMarkdown {
                id,
                path,
                content: content(c),
                prior_revision: digest(&v["prior_revision"]),
            })
        }
        "unindexed_markdown_to_record" => {
            Op::UnindexedMarkdownToRecord(UnindexedMarkdownToRecord {
                id,
                path,
                doc,
                prior: content(p),
            })
        }
        "ordinary_file_to_record" => Op::OrdinaryFileToRecord(OrdinaryFileToRecord {
            id,
            path,
            doc,
            prior: content(p),
        }),
        "file_delete" => Op::FileDelete(FileDelete {
            id,
            base,
            if_revision,
        }),
        "file_move" => Op::FileMove(FileMove {
            id,
            from: v["from"].as_str().unwrap().into(),
            to: v["to"].as_str().unwrap().into(),
            update_refs: v["update_refs"].as_bool().unwrap_or(false),
            if_revision,
        }),
        "sync_settings" => Op::SyncSettings(settings(&v["settings"])),
        "conflict_dismiss" => Op::ConflictDismiss(ConflictDismiss {
            record: id,
            mutation: fixture_id(v["mutation"].as_str().unwrap()),
        }),
        _ => panic!("unexpected file operation"),
    }
}

pub fn effect(e: &Effect, names: &BTreeMap<Uuid, String>) -> Value {
    match e {
        Effect::PutFile { id, path, blob } => {
            json!({"kind":"put_file","id":names[id],"path":path,"content":descriptor(FileContent::Blob(*blob))})
        }
        Effect::PutAttachmentFile {
            id,
            path,
            content,
            mtime,
        } => {
            json!({"kind":"put_attachment_file","id":names[id],"path":path,"content":descriptor(FileContent::AttachmentV1(*content)),"mtime":mtime})
        }
        Effect::PutUnindexedMarkdown { id, path, content } => {
            json!({"kind":"put_unindexed_markdown","id":names[id],"path":path,"content":descriptor(*content)})
        }
        Effect::ReindexUnindexedMarkdown { id, path, doc } => {
            json!({"kind":"reindex_unindexed_markdown","id":names[id],"path":path,"document":doc})
        }
        Effect::ReindexOrdinaryFile { id, path, doc } => {
            json!({"kind":"reindex_ordinary_file","id":names[id],"path":path,"document":doc})
        }
        Effect::RemoveFile { id, path } => json!({"kind":"remove_file","id":names[id],"path":path}),
        Effect::PutSettings(s) => json!({"kind":"put_settings","settings":policy(s)}),
        _ => panic!("unexpected effect"),
    }
}
