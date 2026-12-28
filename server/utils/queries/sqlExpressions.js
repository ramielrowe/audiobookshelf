/**
 * SQL expressions that have no portable form. Raw queries must build them with these functions, so that the parts that
 * differ between databases stay in this file.
 *
 * Column names are inserted as they are. Never pass user input as a column or condition: use replacements.
 */

/**
 * Table with one row for each entry of a JSON list, for use in a FROM clause. Read the entries as `json_each.value`.
 * Always add `isJson(column)` to the WHERE clause.
 *
 * @param {string} column
 * @returns {string}
 */
function jsonEach(column) {
  return `json_each(${column})`
}

/**
 * Whether a column holds valid JSON
 *
 * @param {string} column
 * @returns {string}
 */
function isJson(column) {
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
  return `json_extract(${value}, '$.${path.join('.')}')`
}

/**
 * Whole number at the start of a text, such as 1999 for "1999-05". Zero if it does not start with a number, and null if it is null.
 *
 * @param {string} value
 * @returns {string}
 */
function textToInteger(value) {
  return `CAST(${value} AS INTEGER)`
}

/**
 * Number at the start of a text, such as 2.5 for "2.5a". Zero if it does not start with a number, and null if it is null.
 *
 * @param {string} value
 * @returns {string}
 */
function textToFloat(value) {
  return `CAST(${value} AS FLOAT)`
}

module.exports = { jsonEach, isJson, jsonEntryCount, jsonText, jsonNumber, textToInteger, textToFloat }
