const text = (maxLength) => ({ type: 'string', maxLength });
const field = {
  type: 'object', additionalProperties: false, required: ['label', 'before', 'after'],
  properties: { label: text(48), before: text(120), after: text(120) },
};
const properties = {
  title: text(80),
  role: text(48),
  template: { type: 'string', enum: ['list', 'form', 'detail'] },
  fields: { type: 'array', minItems: 1, maxItems: 8, items: field },
  action: text(120),
  assumption: text(240),
  durationMs: { type: 'integer', minimum: 1500, maximum: 60000 },
};

export const storyboardSceneSchema = {
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
};

function hasShape(value, schema) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === schema.required.length && schema.required.every((key) => Object.hasOwn(value, key));
}

function fitsText(value, schema) {
  return typeof value === 'string' && [...value].length <= schema.maxLength;
}

export function isStoryboardScene(value) {
  if (!hasShape(value, storyboardSceneSchema)) return false;
  const { title, role, template, fields, action, assumption, durationMs } = value;
  return fitsText(title, properties.title) && Boolean(title.trim()) && fitsText(role, properties.role) && Boolean(role.trim())
    && fitsText(action, properties.action) && Boolean(action.trim()) && fitsText(assumption, properties.assumption)
    && properties.template.enum.includes(template) && Number.isInteger(durationMs)
    && durationMs >= properties.durationMs.minimum && durationMs <= properties.durationMs.maximum
    && Array.isArray(fields) && fields.length >= properties.fields.minItems && fields.length <= properties.fields.maxItems
    && Array.from(fields).every((item) => hasShape(item, field) && fitsText(item.label, field.properties.label) && item.label.trim()
      && fitsText(item.before, field.properties.before) && fitsText(item.after, field.properties.after)
      && (item.before.trim() || item.after.trim()));
}
