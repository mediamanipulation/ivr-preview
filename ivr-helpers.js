/**
 * ivr-helpers.js
 * Custom Handlebars helpers for IVR/Autocall scripting.
 *
 * Two supported export patterns:
 *   Pattern A (object): module.exports = { helperName: fn, ... }
 *   Pattern B (function): module.exports = (Handlebars) => { Handlebars.registerHelper(...) }
 *
 * This file uses Pattern A.
 */

module.exports = {

  /**
   * Render a dollar amount with Polly-friendly spoken formatting.
   * Uses SSML say-as for Polly. Wrap template in <speak> tags to activate.
   *
   * @category SSML
   * @param {number} amount - The dollar amount to speak
   * @returns {string} SSML markup with spoken dollar/cent values
   * @example {{speakCurrency 247.50}}
   * @output <say-as interpret-as="cardinal">247</say-as> dollars and <say-as interpret-as="cardinal">50</say-as> cents
   * @example {{speakCurrency 100}}
   * @output <say-as interpret-as="cardinal">100</say-as> dollars
   * @since 1.0.0
   * @see speakDate
   * @see spellDigits
   */
  speakCurrency(amount) {
    const num = parseFloat(amount);
    if (isNaN(num)) return amount;
    const dollars = Math.floor(num);
    const cents = Math.round((num - dollars) * 100);
    if (cents > 0) {
      return `<say-as interpret-as="cardinal">${dollars}</say-as> dollars and <say-as interpret-as="cardinal">${cents}</say-as> cents`;
    }
    return `<say-as interpret-as="cardinal">${dollars}</say-as> dollars`;
  },

  /**
   * Speak a date naturally via SSML.
   *
   * @category SSML
   * @param {string} dateStr - The date string in MM/DD/YYYY format
   * @returns {string} SSML say-as date markup
   * @example {{speakDate "03/15/2025"}}
   * @output <say-as interpret-as="date" format="mdy">03/15/2025</say-as>
   */
  speakDate(dateStr) {
    return `<say-as interpret-as="date" format="mdy">${dateStr}</say-as>`;
  },

  /**
   * Spell out an account or confirmation number digit by digit.
   *
   * @category SSML
   * @param {string} str - The string of digits to spell out
   * @returns {string} SSML say-as digits markup
   * @example {{spellDigits "4521"}}
   * @output <say-as interpret-as="digits">4521</say-as>
   */
  spellDigits(str) {
    return `<say-as interpret-as="digits">${str}</say-as>`;
  },

  /**
   * Speak a phone number naturally.
   *
   * @category SSML
   * @param {string} phone - The phone number to speak
   * @returns {string} SSML say-as telephone markup
   * @example {{speakPhone "8005551234"}}
   * @output <say-as interpret-as="telephone">8005551234</say-as>
   */
  speakPhone(phone) {
    return `<say-as interpret-as="telephone">${phone}</say-as>`;
  },

  /**
   * Add a Polly pause of N milliseconds.
   *
   * @category SSML
   * @param {number} ms - Duration of the pause in milliseconds
   * @returns {string} SSML break element
   * @example {{pause 500}}
   * @output <break time="500ms"/>
   * @example {{pause 1000}}
   * @output <break time="1000ms"/>
   */
  pause(ms) {
    return `<break time="${ms}ms"/>`;
  },

  /**
   * Conditional block: render content if two values are equal (string comparison).
   *
   * @category Conditional
   * @param {string} a - First value to compare
   * @param {string} b - Second value to compare
   * @returns {string} The rendered block content or inverse
   * @example {{#ifEq status "overdue"}}You owe money{{else}}You're all set{{/ifEq}}
   * @output You owe money (when status is "overdue")
   * @since 1.0.0
   * @see ifNe
   * @see ifGt
   */
  ifEq(a, b, options) {
    return String(a) === String(b) ? options.fn(this) : options.inverse(this);
  },

  /**
   * Conditional block: render content if two values are NOT equal.
   *
   * @category Conditional
   * @param {string} a - First value to compare
   * @param {string} b - Second value to compare
   * @returns {string} The rendered block content or inverse
   * @example {{#ifNe status "active"}}Your account is not active{{/ifNe}}
   * @output Your account is not active (when status is not "active")
   */
  ifNe(a, b, options) {
    return String(a) !== String(b) ? options.fn(this) : options.inverse(this);
  },

  /**
   * Conditional block: render content if first value is greater than second (numeric).
   *
   * @category Conditional
   * @param {number} a - Value to check
   * @param {number} b - Threshold value
   * @returns {string} The rendered block content or inverse
   * @example {{#ifGt missedPayments 0}}You have missed payments.{{/ifGt}}
   * @output You have missed payments. (when missedPayments > 0)
   */
  ifGt(a, b, options) {
    return Number(a) > Number(b) ? options.fn(this) : options.inverse(this);
  },

  /**
   * Uppercase a string. Useful for agent names or emphasis.
   *
   * @category Utility
   * @param {string} str - The string to uppercase
   * @returns {string} The uppercased string
   * @example {{upper "hello"}}
   * @output HELLO
   */
  upper(str) {
    return String(str).toUpperCase();
  },

  /**
   * Lowercase a string.
   *
   * @category Utility
   * @param {string} str - The string to lowercase
   * @returns {string} The lowercased string
   * @example {{lower "HELLO"}}
   * @output hello
   */
  lower(str) {
    return String(str).toLowerCase();
  },

  /**
   * Trim leading and trailing whitespace.
   *
   * @category Utility
   * @param {string} str - The string to trim
   * @returns {string} The trimmed string
   * @example {{trim "  hello  "}}
   * @output hello
   */
  trim(str) {
    return String(str).trim();
  },

  /**
   * Format a number as a spoken ordinal (1st, 2nd, 3rd...).
   * Useful for menu options in IVR flows.
   *
   * @category Utility
   * @param {number} n - The number to format as ordinal
   * @returns {string} The ordinal string
   * @example {{ordinal 1}}
   * @output 1st
   * @example {{ordinal 3}}
   * @output 3rd
   * @example {{ordinal 22}}
   * @output 22nd
   */
  ordinal(n) {
    const num = parseInt(n, 10);
    const suffix = ['th','st','nd','rd'];
    const v = num % 100;
    return num + (suffix[(v - 20) % 10] || suffix[v] || suffix[0]);
  },

  /**
   * Choose between two values based on a boolean condition.
   *
   * @category Utility
   * @param {boolean} condition - The condition to evaluate
   * @param {string} trueVal - Value returned when condition is truthy
   * @param {string} falseVal - Value returned when condition is falsy
   * @returns {string} The selected value
   * @example {{pick isPremiumMember "valued member" "customer"}}
   * @output valued member (when isPremiumMember is truthy)
   */
  pick(condition, trueVal, falseVal) {
    return condition ? trueVal : falseVal;
  },

};
