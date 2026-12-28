/**
 * SQL expressions that have no portable form. Raw queries must build them with these functions, so that the parts that
 * differ between databases stay in this file.
 *
 * SQLite reads numbers and JSON leniently, so the Postgres versions avoid errors on values that SQLite accepts.
 *
 * Column names are inserted as they are. Never pass user input as a column or condition: use replacements.
 */

const { v5: uuidv5 } = require('uuid')

const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
/** Never change this: ids that were saved with it would no longer be found */
const MALFORMED_ID_NAMESPACE = 'f6fe6d5d-10e4-4033-a53b-142141890d6a'

/** Loaded on use, because Database also uses this file */
const getSequelize = () => require('../../Database').sequelize

function isPostgres() {
  return getSequelize().getDialect() === 'postgres'
}

/**
 * Table with one row for each entry of a JSON list, for use in a FROM clause. Read the entries as `json_each.value`.
 * Always add `isJson(column)` to the WHERE clause.
 *
 * @param {string} column
 * @returns {string}
 */
function jsonEach(column) {
  if (isPostgres()) return `json_array_elements_text(CASE WHEN json_typeof(${column}) = 'array' THEN ${column} END) AS json_each(value)`
  return `json_each(${column})`
}

/**
 * Whether a column holds valid JSON
 *
 * @param {string} column
 * @returns {string}
 */
function isJson(column) {
  // Postgres checks JSON when it is stored
  if (isPostgres()) return 'TRUE'
  return `json_valid(${column})`
}

/**
 * Number of entries in a JSON list that match a condition on `json_each.value`
 *
 * @example jsonEntryCount('tags', 'json_each.value IN (:tags)')
 *
 * @param {string} column
 * @param {string} condition
 * @returns {string}
 */
function jsonEntryCount(column, condition) {
  return `(SELECT count(*) FROM ${jsonEach(column)} WHERE ${isJson(column)} AND ${condition})`
}

/**
 * Text at a path in a JSON value. If the value there is a number, SQLite returns it as a number.
 *
 * @example jsonText('json_each.value', 'metadata', 'filename')
 *
 * @param {string} value
 * @param {...string} path
 * @returns {string}
 */
function jsonText(value, ...path) {
  if (isPostgres()) return `(CAST(${value} AS json) #>> '{${path.join(',')}}')`
  return `json_extract(${value}, '$.${path.join('.')}')`
}

/**
 * Number at a path in a JSON value
 *
 * @param {string} value
 * @param {...string} path
 * @returns {string}
 */
function jsonNumber(value, ...path) {
  if (isPostgres()) return textToFloat(jsonText(value, ...path))
  return `json_extract(${value}, '$.${path.join('.')}')`
}

/**
 * Postgres only. Zero if the text does not start with a number, and null if it is null, as when SQLite casts text.
 *
 * @param {string} value
 * @param {string} pattern - Regular expression that matches the number
 * @param {string} type
 * @returns {string}
 */
function leadingNumber(value, pattern, type) {
  return `CASE WHEN ${value} IS NOT NULL THEN COALESCE(CAST(substring(${value} from '^\\s*(${pattern})') AS ${type}), 0) END`
}

/**
 * Whole number at the start of a text, such as 1999 for "1999-05". Zero if it does not start with a number, and null if it is null.
 *
 * @param {string} value
 * @returns {string}
 */
function textToInteger(value) {
  if (isPostgres()) return leadingNumber(value, '[+-]?[0-9]{1,200}', 'NUMERIC')
  return `CAST(${value} AS INTEGER)`
}

/**
 * Number at the start of a text, such as 2.5 for "2.5a". Zero if it does not start with a number, and null if it is null.
 *
 * @param {string} value
 * @returns {string}
 */
function textToFloat(value) {
  if (isPostgres()) return leadingNumber(value, '[+-]?(?:[0-9]{1,200}(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]{1,2})?', 'FLOAT')
  return `CAST(${value} AS FLOAT)`
}

/**
 * Text without its accents. On SQLite this needs the libnusqlite3 extension.
 *
 * @param {string} value
 * @returns {string}
 */
function withoutAccents(value) {
  // Splits each letter from its accents, then removes the accents. Letters with a stroke cannot be split, so they are replaced.
  if (isPostgres()) return `translate(regexp_replace(normalize(${value}, NFD), '[\\u0300-\\u036f]', '', 'g'), 'ØøĐđĦħŁł', 'OoDdHhLl')`
  return `unaccent(${value})`
}

/**
 * Whether a text contains another, ignoring case. `%` and `_` in the search text are wildcards.
 *
 * @param {string} value
 * @param {string} text - Search text. This is escaped, so it can be user input
 * @returns {string}
 */
function containsText(value, text) {
  const pattern = getSequelize().escape(`%${text}%`)
  // The collation makes Postgres ignore the case of all letters, whatever the locale of the database.
  // Without ESCAPE '', a backslash would escape the next character.
  if (isPostgres()) return `${value} COLLATE "und-x-icu" ILIKE ${pattern} ESCAPE ''`
  return `${value} LIKE ${pattern}`
}

/**
 * Id to look for in a raw query. Postgres raises an error for one that is not a UUID, where SQLite finds nothing.
 * Conditions on models do not need this.
 *
 * @param {string} id
 * @returns {string}
 */
function searchableId(id) {
  return isPostgres() ? uuidOrNoMatch(id) : id
}

/**
 * @param {*} id
 * @returns {string} The id, or if it is not a UUID, one that nothing has
 */
function uuidOrNoMatch(id) {
  if (UUID_PATTERN.test(id)) return id
  // The highest UUID, which is never generated
  return 'ffffffff-ffff-ffff-ffff-ffffffffffff'
}

/**
 * Id to save for a record whose id was chosen by an app. SQLite saves any text. On Postgres an id that is not a UUID is
 * replaced by one that is always the same for that text, so that the record is found again.
 *
 * @param {string} id
 * @returns {string}
 */
function savableId(id) {
  return isPostgres() && id !== null && id !== undefined ? toUuid(id) : id
}

/**
 * @param {*} id
 * @returns {string} The id, or if it is not a UUID, one that is always the same for that text
 */
function toUuid(id) {
  return UUID_PATTERN.test(id) ? id : uuidv5(String(id), MALFORMED_ID_NAMESPACE)
}

/**
 * Order for a list that is limited or read one page at a time.
 *
 * Postgres sorts nulls last where SQLite sorts them first, and may return tied rows in a different order for each page.
 *
 * @param {import('sequelize').OrderItem[]} order
 * @returns {import('sequelize').OrderItem[]}
 */
function pagedOrder(order) {
  if (!isPostgres()) return order
  const nullOrder = { ASC: 'ASC NULLS FIRST', DESC: 'DESC NULLS LAST' }
  const sameNulls = order.map((item) => (Array.isArray(item) ? item.map((part) => nullOrder[part] || part) : item))
  return [...sameNulls, ['id', 'ASC']]
}

/**
 * Order for a list that has no other order: in the order that the rows were added.
 *
 * SQLite reads the rows of a table in this order. Postgres returns them in any order, which changes when rows are updated.
 *
 * @param {...import('sequelize').ModelStatic<import('sequelize').Model>} path - Included models that lead to the rows, if they are not of the main model
 * @returns {import('sequelize').OrderItem[]}
 */
function addedOrder(...path) {
  if (!isPostgres()) return []
  // Rows that were added together have the same time
  return [
    [...path, 'createdAt', 'ASC'],
    [...path, 'id', 'ASC']
  ]
}

module.exports = { jsonEach, isJson, jsonEntryCount, jsonText, jsonNumber, textToInteger, textToFloat, withoutAccents, containsText, searchableId, uuidOrNoMatch, savableId, toUuid, pagedOrder, addedOrder }
