/**
 * Input validation utilities and middleware
 */

const UUID_REGEX  = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A plain address only. Mail libraries read <>, (), quotes, commas, colons,
// semicolons, brackets and backslashes as display names, comments, groups or
// several addresses, which would put free text in the To: header and let one
// mailbox be written in endless forms.
const EMAIL_CHAR = String.raw`[^\s@<>()[\]\\,;:"\p{Cc}]`;
const EMAIL_REGEX = new RegExp(`^${EMAIL_CHAR}+@${EMAIL_CHAR}+\\.${EMAIL_CHAR}+$`, "u");

/**
 * Validate if a string is a valid UUID v4
 */
function isValidUUID(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/**
 * Validate if a string is within max length
 */
function isValidLength(value, maxLength = 500) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/**
 * Validate if a value is an integer in range
 */
function isValidRange(value, min, max) {
  const num = parseInt(value, 10);
  return !isNaN(num) && num >= min && num <= max;
}

/**
 * Validate that a URL uses http:// or https:// (rejects javascript:, data:, etc.)
 */
function isValidUrl(value) {
  return typeof value === 'string' && (value.startsWith('https://') || value.startsWith('http://'));
}

/**
 * Validate a basic email address format
 */
function isValidEmail(value) {
  return typeof value === 'string' && EMAIL_REGEX.test(value);
}

/**
 * Shorten text for quoting in an error message
 */
function excerpt(text, maxLength = 60) {
  const chars = Array.from(text); // code points, so an emoji is never split
  return chars.length > maxLength ? `${chars.slice(0, maxLength).join('').trimEnd()}…` : text;
}

/**
 * Join quoted excerpts of texts for an error message
 */
function quoteList(texts) {
  return texts.map((t) => `"${excerpt(t)}"`).join(', ');
}

/**
 * Validate array of UUIDs from query parameter
 */
function validateUUIDArray(arr) {
  if (!Array.isArray(arr)) return false;
  return arr.every(id => isValidUUID(id));
}

/**
 * Middleware to validate UUID route parameters
 */
function validateUUIDParam(paramName) {
  return (req, res, next) => {
    const value = req.params[paramName];
    if (!isValidUUID(value)) {
      return res.status(400).json({ error: `Virheellinen tunnus: ${paramName}` });
    }
    next();
  };
}

/**
 * Middleware to validate string length in request body
 */
function validateBodyField(fieldName, maxLength = 500, required = true) {
  return (req, res, next) => {
    const value = req.body[fieldName];
    
    if (required && (!value || typeof value !== 'string' || !value.trim())) {
      return res.status(400).json({ error: `Kenttä vaaditaan: ${fieldName}` });
    }
    
    if (value && !isValidLength(value, maxLength)) {
      return res.status(400).json({ 
        error: `Kenttä '${fieldName}' on liian pitkä (maksimi: ${maxLength} merkkiä)` 
      });
    }
    
    next();
  };
}

/**
 * The optional `expectedEmail` of a candidate link rotation (#193): the
 * address the user was shown. Returns null when the body has none (no check),
 * "" for an expected missing address ("" or null), the string otherwise, and
 * undefined when it is not a string (the caller answers 400).
 */
function expectedEmailParam(body) {
  if (body == null || !Object.hasOwn(body, "expectedEmail")) return null;
  const value = body.expectedEmail;
  if (value === null) return "";
  return typeof value === "string" ? value : undefined;
}

module.exports = {
  expectedEmailParam,
  isValidUUID,
  isValidLength,
  isValidRange,
  isValidUrl,
  isValidEmail,
  validateUUIDArray,
  validateUUIDParam,
  excerpt,
  quoteList,
  validateBodyField,
};
