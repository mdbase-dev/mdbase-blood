//! Builder methods translate the Rust public API into the same commands
//! used by the native CLI and the Node and Python folder clients.
use crate::{Record, RecordId, Revision};
use serde_json::{Map, Value, json};
use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Id(RecordId),
    Path(String),
}
impl From<RecordId> for Target {
    fn from(id: RecordId) -> Self {
        Self::Id(id)
    }
}
impl From<&Record> for Target {
    fn from(row: &Record) -> Self {
        Self::Id(row.id)
    }
}
impl From<String> for Target {
    fn from(path: String) -> Self {
        Self::Path(path)
    }
}
impl From<&String> for Target {
    fn from(path: &String) -> Self {
        Self::Path(path.clone())
    }
}
impl From<&str> for Target {
    fn from(path: &str) -> Self {
        Self::Path(path.into())
    }
}
impl fmt::Display for Target {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Id(id) => id.fmt(f),
            Self::Path(path) => f.write_str(path),
        }
    }
}
impl Target {
    pub(crate) fn encode(self) -> Value {
        match self {
            Self::Id(id) => json!({"id":id}),
            Self::Path(path) => json!({"path":path}),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Order {
    Asc,
    Desc,
}

#[derive(Debug, Clone)]
pub struct Query(Value);
impl Default for Query {
    fn default() -> Self {
        Self::all()
    }
}
impl From<Value> for Query {
    fn from(query: Value) -> Self {
        Self(query)
    }
}
impl Query {
    pub fn all() -> Self {
        Self(json!({}))
    }
    pub fn of_type(name: impl Into<String>) -> Self {
        Self::all().types([name])
    }
    pub fn from_json(query: Value) -> Self {
        Self(query)
    }
    pub fn to_json(&self) -> Value {
        self.0.clone()
    }

    fn put(mut self, k: &str, v: Value) -> Self {
        // Preserve invalid raw input for the engine's normal diagnostics.
        if let Some(fields) = self.0.as_object_mut() {
            fields.insert(k.into(), v);
        }
        self
    }
    pub fn types<I: IntoIterator<Item = S>, S: Into<String>>(self, names: I) -> Self {
        self.put(
            "types",
            Value::Array(names.into_iter().map(|n| Value::String(n.into())).collect()),
        )
    }
    pub fn filter(self, cel: impl Into<String>) -> Self {
        self.put("where", Value::String(cel.into()))
    }
    pub fn order_by(mut self, field: impl Into<String>, order: Order) -> Self {
        let direction = match order {
            Order::Asc => "asc",
            Order::Desc => "desc",
        };
        if let Some(fields) = self.0.as_object_mut()
            && let Some(items) = fields
                .entry("order_by")
                .or_insert_with(|| json!([]))
                .as_array_mut()
        {
            items.push(json!({"field":field.into(),"direction":direction}));
        }
        self
    }
    pub fn limit(self, n: u64) -> Self {
        self.put("limit", n.into())
    }
    pub fn offset(self, n: u64) -> Self {
        self.put("offset", n.into())
    }
    pub fn with_body(self) -> Self {
        self.put("include_body", true.into())
    }
    pub fn timezone(self, tz: impl Into<String>) -> Self {
        self.put("timezone", Value::String(tz.into()))
    }
}

#[derive(Debug, Clone, Default)]
pub struct Create(Map<String, Value>);
impl Create {
    pub fn derived() -> Self {
        Self::default()
    }
    pub fn at(path: impl Into<String>) -> Self {
        let mut fields = Map::new();
        fields.insert("path".into(), Value::String(path.into()));
        Self(fields)
    }
    pub fn field(mut self, key: impl Into<String>, value: impl Into<Value>) -> Self {
        self.0.entry("frontmatter").or_insert_with(|| json!({}))[key.into()] = value.into();
        self
    }
    pub fn frontmatter(mut self, object: Value) -> Self {
        if let Value::Object(fields) = object {
            for (key, v) in fields {
                self = self.field(key, v);
            }
        }
        self
    }
    pub fn type_name(mut self, name: impl Into<String>) -> Self {
        self.0.insert("type".into(), Value::String(name.into()));
        self
    }
    pub fn body(mut self, body: impl Into<String>) -> Self {
        self.0.insert("body".into(), Value::String(body.into()));
        self
    }
    pub fn document(mut self, text: impl Into<String>) -> Self {
        self.0.insert("document".into(), Value::String(text.into()));
        self
    }
}

macro_rules! targeted {
    ($($t:ident),+) => {$(
        #[derive(Debug,Clone)]
        pub struct $t(Map<String,Value>);
        impl $t {
            fn with_target(target:impl Into<Target>)->Self {
                let mut fields=Map::new();
                fields.insert("target".into(),target.into().encode());
                Self(fields)
            }
            pub fn if_revision(mut self, revision:Revision)->Self {
                self.0.insert("ifRevision".into(),Value::String(revision.to_string())); self
            }
        }
    )+};
}
targeted!(Update, Replace, Rename, Delete);

impl Update {
    pub fn at(target: impl Into<Target>) -> Self {
        Self::with_target(target)
    }
    pub fn set(mut self, key: impl Into<String>, value: impl Into<Value>) -> Self {
        self.0.entry("set").or_insert_with(|| json!({}))[key.into()] = value.into();
        self
    }
    pub fn unset(mut self, key: impl Into<String>) -> Self {
        if let Value::Array(keys) = self.0.entry("unset").or_insert_with(|| json!([])) {
            keys.push(Value::String(key.into()));
        }
        self
    }
    fn items(mut self, method: &str, key: String, values: impl IntoIterator<Item = Value>) -> Self {
        let fields = self.0.entry(method).or_insert_with(|| json!({}));
        if let Some(items) = fields.get_mut(&key).and_then(Value::as_array_mut) {
            items.extend(values);
        } else {
            fields[key] = Value::Array(values.into_iter().collect());
        }
        self
    }
    pub fn add(self, key: impl Into<String>, values: impl IntoIterator<Item = Value>) -> Self {
        self.items("add", key.into(), values)
    }
    pub fn remove(self, key: impl Into<String>, values: impl IntoIterator<Item = Value>) -> Self {
        self.items("remove", key.into(), values)
    }
    pub fn body(mut self, body: impl Into<String>) -> Self {
        self.0.insert("body".into(), Value::String(body.into()));
        self
    }
}
impl Delete {
    pub fn at(target: impl Into<Target>) -> Self {
        Self::with_target(target)
    }
}
impl Replace {
    pub fn at(target: impl Into<Target>, document: impl Into<String>) -> Self {
        let mut op = Self::with_target(target);
        op.0.insert("document".into(), Value::String(document.into()));
        op
    }
}
impl Rename {
    pub fn new(from: impl Into<Target>, to: impl Into<String>) -> Self {
        let mut op = Self::with_target(from);
        op.0.insert("to".into(), Value::String(to.into()));
        op
    }
    pub fn keep_refs(mut self) -> Self {
        self.0.insert("updateRefs".into(), false.into());
        self
    }
}
macro_rules! operations {
    ($($t:ident => $key:literal),+) => {
        #[derive(Debug,Clone)]
        pub enum Op { $($t($t)),+ }
        $(impl From<$t> for Op { fn from(item:$t)->Self { Self::$t(item) } })+
        impl Op {
            pub(crate) fn encode(self)->Value {
                let (name,mut fields)=match self { $(Self::$t(op) => ($key,op.0)),+ };
                fields.insert("op".into(),Value::String(name.into()));
                Value::Object(fields)
            }
        }
    };
}
operations!(Create=>"create", Update=>"update", Replace=>"replace", Delete=>"delete", Rename=>"rename");
