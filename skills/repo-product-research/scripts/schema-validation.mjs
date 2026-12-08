// Fail-closed implementation of the subset used by check-v2.schema.json.
// Unsupported schema keywords or malformed schemas are errors, never ignored.
const supported = new Set(['$schema','title','type','required','properties','minItems','items','oneOf','const','minLength','minimum','pattern']);
const types = new Set(['object','array','string','integer','number','boolean','null']);
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);

export function inspectSchema(schema, path = '$') {
  if (!object(schema)) throw new Error(`${path}: schema must be an object`);
  for (const key of Object.keys(schema)) if (!supported.has(key)) throw new Error(`${path}: unsupported schema keyword ${key}`);
  if (schema.$schema !== undefined && schema.$schema !== 'https://json-schema.org/draft/2020-12/schema') throw new Error(`${path}: unsupported schema dialect`);
  if (schema.title !== undefined && typeof schema.title !== 'string') throw new Error(`${path}: title must be a string`);
  if (schema.type !== undefined && !types.has(schema.type)) throw new Error(`${path}: unsupported type`);
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(x => typeof x !== 'string') || new Set(schema.required).size !== schema.required.length)) throw new Error(`${path}: invalid required`);
  for (const key of ['minItems','minLength']) if (schema[key] !== undefined && (!Number.isInteger(schema[key]) || schema[key] < 0)) throw new Error(`${path}: invalid ${key}`);
  if (schema.minimum !== undefined && (typeof schema.minimum !== 'number' || !Number.isFinite(schema.minimum))) throw new Error(`${path}: invalid minimum`);
  if (schema.pattern !== undefined) { if (typeof schema.pattern !== 'string') throw new Error(`${path}: invalid pattern`); new RegExp(schema.pattern, 'u'); }
  if (schema.properties !== undefined) { if (!object(schema.properties)) throw new Error(`${path}: properties must be an object`); for (const [k,v] of Object.entries(schema.properties)) inspectSchema(v, `${path}.properties.${k}`); }
  if (schema.items !== undefined) inspectSchema(schema.items, `${path}.items`);
  if (schema.oneOf !== undefined) { if (!Array.isArray(schema.oneOf) || schema.oneOf.length === 0) throw new Error(`${path}: oneOf must be nonempty`); schema.oneOf.forEach((v,i) => inspectSchema(v, `${path}.oneOf[${i}]`)); }
}

export function validateSchema(schema, value, path = '$') {
  const errors = [];
  const add = message => errors.push(`${path}: ${message}`);
  const validType = t => ({object:object(value),array:Array.isArray(value),string:typeof value==='string',integer:Number.isInteger(value),number:typeof value==='number' && Number.isFinite(value),boolean:typeof value==='boolean',null:value===null})[t];
  if (schema.type !== undefined && !validType(schema.type)) { add(`expected ${schema.type}`); return errors; }
  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) add('const mismatch');
  if (object(value)) {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value,key)) add(`missing ${key}`);
    for (const [key,sub] of Object.entries(schema.properties ?? {})) if (Object.hasOwn(value,key)) errors.push(...validateSchema(sub,value[key],`${path}.${key}`));
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) add(`minItems ${schema.minItems}`);
    if (schema.items !== undefined) value.forEach((x,i) => errors.push(...validateSchema(schema.items,x,`${path}[${i}]`)));
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) add(`minLength ${schema.minLength}`);
    if (schema.pattern !== undefined && !(new RegExp(schema.pattern,'u')).test(value)) add('pattern mismatch');
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) add(`minimum ${schema.minimum}`);
  if (schema.oneOf !== undefined && schema.oneOf.filter(s => validateSchema(s,value,path).length === 0).length !== 1) add('oneOf requires exactly one matching schema');
  return errors;
}
