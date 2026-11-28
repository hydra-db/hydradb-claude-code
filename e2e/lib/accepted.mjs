// What POST /context/ingest accepts, by field and item key, with the JSON type the server
// decodes each into. Taken from hydradb-application: memories items are
// domain/memories/models.go MemoryItem, app_knowledge items are domain/ingestion/models.go
// AppKnowledgeModel (plus the `metadata` and `additional_metadata` aliases its parser maps),
// and document_metadata items are the list in the ENG-5284 contract.
//
// A wrong type is refused with 400. An unknown key is accepted and dropped, which loses
// what the caller meant to store, so both count as violations.

const MEMORY_ITEM = {
  source_id: "string",
  title: "string",
  text: "string",
  user_assistant_pairs: "array",
  is_markdown: "boolean",
  infer: "boolean",
  custom_instructions: "string",
  user_name: "string",
  observation_date: "string",
  evidence_kind: "string",
  evidence_subject: "string",
  metadata: "object",
  additional_metadata: "object"
};

const APP_KNOWLEDGE_ITEM = {
  id: "string",
  tenant_id: "string",
  sub_tenant_id: "string",
  title: "string",
  source: "string",
  description: "string",
  url: "string",
  timestamp: "string",
  content: "object",
  tenant_metadata: "object",
  document_metadata: "object",
  meta: "object",
  metadata: "object",
  additional_metadata: "object",
  relations: "object",
  app_kind: "string",
  app_provider: "string",
  app_external_id: "string",
  app_fields: "object",
  app_attachments: "array",
  app_comments: "array",
  app_relations: "array",
  app_metadata: "object",
  evidence_kind: "string",
  evidence_subject: "string",
  infer: "boolean",
  acl: "array"
};

const DOCUMENT_METADATA_KEYS = new Set([
  "id",
  "source_id",
  "file_id",
  "infer",
  "metadata",
  "additional_metadata",
  "document_metadata",
  "relations",
  "evidence_kind",
  "evidence_subject"
]);

const FORM_FIELDS = new Set([
  "database",
  "tenant_id",
  "collection",
  "sub_tenant_id",
  "type",
  "upsert",
  "infer",
  "memories",
  "app_knowledge",
  "documents",
  "document_metadata",
  "graph_payload",
  "custom_instructions"
]);

function typeOf(value) {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

function checkItems(field, raw, schema, violations) {
  let items;
  try {
    items = JSON.parse(raw);
  } catch {
    violations.push(`${field} is not valid JSON`);
    return;
  }
  for (const [index, item] of (Array.isArray(items) ? items : [items]).entries()) {
    for (const [key, value] of Object.entries(item || {})) {
      if (value === undefined) continue;
      if (!(key in schema)) {
        violations.push(`${field}[${index}] has key "${key}" the API does not read`);
      } else if (typeOf(value) !== schema[key]) {
        violations.push(`${field}[${index}].${key} is ${typeOf(value)}, the API decodes ${schema[key]}`);
      }
    }
  }
}

/**
 * Violations in one recorded POST /context/ingest multipart body, as readable strings.
 * @param {Record<string,string>} form - the parsed multipart fields
 */
export function ingestBodyViolations(form) {
  const violations = [];
  for (const key of Object.keys(form)) {
    if (!FORM_FIELDS.has(key)) {
      violations.push(`form field "${key}" is not a POST /context/ingest field`);
    }
  }
  if (form.upsert !== undefined && !/^(true|false|1|0)$/.test(form.upsert)) {
    violations.push(`upsert is "${form.upsert}", the API accepts true/false/1/0`);
  }
  if (!["memory", "knowledge"].includes(form.type)) {
    violations.push(`type is "${form.type}"`);
  }
  if (form.memories !== undefined) checkItems("memories", form.memories, MEMORY_ITEM, violations);
  if (form.app_knowledge !== undefined) checkItems("app_knowledge", form.app_knowledge, APP_KNOWLEDGE_ITEM, violations);
  if (form.document_metadata !== undefined) {
    const items = JSON.parse(form.document_metadata);
    for (const [index, item] of (Array.isArray(items) ? items : [items]).entries()) {
      for (const key of Object.keys(item || {})) {
        if (!DOCUMENT_METADATA_KEYS.has(key)) {
          violations.push(`document_metadata[${index}] has key "${key}" the API refuses`);
        }
      }
    }
  }
  return violations;
}
