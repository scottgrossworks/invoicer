//
//
//

import Client from '../db/Client.js';
import Booking from '../db/Booking.js';
import { isPlausiblePersonName, isWeakIdentity } from '../utils/IdentityFilter.js';

// Parser - Abstract base class for all content parsers
class Parser {


    constructor() {
        if (this.constructor === Parser) {
            throw new Error("Abstract class 'Parser' cannot be instantiated directly.");
        }

        // Common regex patterns used across parsers
        this.PHONE_REGEX = /\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}/g;
        this.EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,3}/g;
    }

    /**
     * GOAL: Sanitize phone numbers by removing all non-digit characters except leading +
     * Handles formats like: 123.456.7890, (123) 456-7890, 123-456-7890, +1 123 456 7890
     * @param {string} phone - Raw phone number string
     * @returns {string} - Cleaned phone number with only digits and optional leading +
     */
    sanitizePhone(phone) {
        if (!phone) return phone;
        // Keep optional + at start, remove all non-digits
        return phone.replace(/^(\+)?[^\d]*/, '$1').replace(/[^\d]/g, '');
    }

    /**
     * GOAL: Sanitize currency values by removing $ and converting to number
     * Handles formats like: $1200, $1,200.00, 1200, 1200.50
     * @param {string|number} currency - Raw currency string or number
     * @returns {number} - Cleaned numeric value
     */
    sanitizeCurrency(currency) {
        if (!currency && currency !== 0) return currency;
        if (typeof currency === 'number') return currency;
        // Remove $ and commas, convert to number
        const cleaned = currency.toString().replace(/[$,]/g, '');
        return parseFloat(cleaned) || 0;
    }

    /**
     * Calculate duration between two ISO date strings
     * Handles dates with embedded time like "2025-07-25T12:00:00-07:00"
     * @param {string} startDate - ISO date string (e.g., "2025-07-25T12:00:00-07:00")
     * @param {string} endDate - ISO date string (e.g., "2025-07-25T15:30:00-07:00")
     * @returns {number|null} - Duration in hours as decimal (e.g., 3.5) or null if invalid
     */
    _calculateDuration(startDate, endDate) {
        if (!startDate || !endDate) return null;
        try {
            const start = new Date(startDate);
            const end = new Date(endDate);

            // Validate dates
            if (isNaN(start.getTime()) || isNaN(end.getTime())) {
                console.warn('Invalid date format in duration calculation:', { startDate, endDate });
                return null;
            }

            const durationMs = end - start;

            // Ensure positive duration
            if (durationMs < 0) {
                console.warn('Negative duration calculated:', { startDate, endDate, durationMs });
                return null;
            }

            const durationHours = durationMs / (1000 * 60 * 60); // Convert to hours
            return parseFloat(durationHours.toFixed(1));

        } catch (error) {
            console.error('Error calculating duration:', error);
            return null;
        }
    }

    /**
     * Build and send an LLM completion request through background.js (avoids CORS).
     * PROVIDER-AGNOSTIC AND CENTRALIZED ON PURPOSE: this used to be copy-pasted,
     * Anthropic-only, in gmail_parser/gcal_parser/client_parser - each copy had to be
     * edited by hand to switch providers, and the config kept drifting back to Claude
     * because there was no single place enforcing it (2026-08-04). llmConfig.type
     * selects the header/auth shape; the request body (model/messages/max_tokens) is
     * OpenAI-compatible and shared by both providers we support.
     * @param {Object} llmConfig - CONFIG.llm (merged with LLM_KEY.json's api-key)
     * @param {string} prompt - Complete prompt text
     * @returns {Promise<Object|null>} proxied response from background.js, or null
     */
    async _sendLLMRequest(llmConfig, prompt) {
        const type = llmConfig.type || 'anthropic';
        const headers = type === 'openrouter'
            ? {
                'Authorization': `Bearer ${llmConfig['api-key']}`,
                'content-type': 'application/json',
                'HTTP-Referer': 'https://theleedz.com',
                'X-Title': 'Leedz Desktop'
            }
            : {
                'x-api-key': llmConfig['api-key'],
                'anthropic-version': llmConfig['anthropic-version'],
                'content-type': 'application/json',
                'anthropic-dangerous-direct-browser-access': 'true'
            };

        const llmRequest = {
            url: `${llmConfig.baseUrl}${llmConfig.endpoints.completions}`,
            method: 'POST',
            headers,
            body: {
                model: llmConfig.provider,
                max_tokens: llmConfig.max_tokens,
                messages: [{ role: 'user', content: prompt }]
            }
        };

        return new Promise((resolve) => {
            // OUTER TIMEOUT (2026-08-17, "hanging forever" fix): MV3 can kill the
            // background service worker mid-fetch, and then this callback NEVER
            // fires -- the spinner spun forever with no error. The background has
            // its own 90s fetch abort; this 100s backstop catches the worker
            // dying entirely.
            let settled = false;
            const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
            const timer = setTimeout(() => {
                console.error('[LLM] no response from background after 100s - giving up');
                finish(null);
            }, 100000);
            try {
                chrome.runtime.sendMessage(
                    { type: 'leedz_llm_request', request: llmRequest },
                    (response) => {
                        clearTimeout(timer);
                        if (chrome.runtime.lastError) {
                            console.error('Chrome runtime error:', chrome.runtime.lastError.message);
                            finish(null);
                        } else {
                            finish(response);
                        }
                    }
                );
            } catch (error) {
                clearTimeout(timer);
                console.error('Exception sending message:', error);
                finish(null);
            }
        });
    }

    /**
     * Pull the completion text out of a provider response envelope.
     * anthropic: {content:[{text}]}   openrouter/openai-compatible: {choices:[{message:{content}}]}
     * @param {Object} llmConfig - CONFIG.llm (used only for .type)
     * @param {Object} response - resolved value from _sendLLMRequest (response.data is the parsed JSON body)
     * @returns {string|null}
     */
    _extractLLMText(llmConfig, response) {
        const data = response?.data;
        if (!data) return null;
        const type = llmConfig.type || 'anthropic';
        if (type === 'openrouter') {
            return data.choices?.[0]?.message?.content || null;
        }
        const firstContent = data.content?.[0];
        return firstContent?.text || firstContent || null;
    }

    /**
     * Parse LLM JSON response and transform flat structure to nested Client/Booking structure.
     * Handles markdown code blocks, sanitizes currency values, parses durations, and maps clientId.
     *
     * This is the canonical implementation shared by all parsers that use LLM extraction.
     *
     * @param {string} content - Raw LLM response content (may include markdown)
     * @returns {Object|null} - Structured object with Client, Booking, Config properties or null if parsing fails
     */
    /**
     * Best-effort JSON extraction from a model response (base method -- all
     * parsers share it; the repair path in gmail_parser reuses it too).
     * Tries the greedy {...} span, then a brace-balanced prefix, then a
     * TRUNCATION REPAIR (2026-08-17, West Covina test): a max_tokens cutoff
     * leaves an UNCLOSED object -- cut back to the last complete top-level
     * "key": value pair and close the brace, so a truncated tail costs one
     * field instead of the entire extraction.
     * @param {string} raw - raw model text
     * @returns {Object|null}
     */
    _salvageJson(raw) {
        const text = String(raw == null ? '' : raw)
            .replace(/```json/gi, '')
            .replace(/```/g, '')
            .trim();

        const start = text.indexOf('{');
        if (start === -1) return null;

        const attempts = [];
        const last = text.lastIndexOf('}');
        if (last > start) attempts.push(text.slice(start, last + 1));

        let depth = 0, inStr = false, esc = false;
        for (let i = start; i < text.length; i++) {
            const ch = text[i];
            if (esc) { esc = false; continue; }
            if (ch === '\\') { esc = true; continue; }
            if (ch === '"') { inStr = !inStr; continue; }
            if (inStr) continue;
            if (ch === '{') depth++;
            else if (ch === '}' && --depth === 0) { attempts.push(text.slice(start, i + 1)); break; }
        }

        let lastComplete = -1;
        depth = 0; inStr = false; esc = false;
        for (let i = start; i < text.length; i++) {
            const ch = text[i];
            if (esc) { esc = false; continue; }
            if (ch === '\\') { esc = true; continue; }
            if (ch === '"') { inStr = !inStr; continue; }
            if (inStr) continue;
            if (ch === '{' || ch === '[') depth++;
            else if (ch === '}' || ch === ']') depth--;
            else if (ch === ',' && depth === 1) lastComplete = i;
        }
        if (lastComplete > start) attempts.push(text.slice(start, lastComplete) + '}');

        for (const candidate of attempts) {
            try { return JSON.parse(candidate); } catch (e) { /* try the next shape */ }
        }
        return null;
    }

    _parseLLMResponse(content) {
        try {
            // Truncation-tolerant JSON extraction (2026-08-17): the old
            // match(/\{[\s\S]*\}/) demanded a closing brace, so a max_tokens
            // cutoff discarded a PERFECT extraction (West Covina test).
            const parsed = this._salvageJson(content);

            if (parsed) {

                // Map LLM fields to our structured state
                const mapped = {
                    Client: {},
                    Booking: {},
                    Config: {}
                };

                const clientFields = Client.getFieldNames();
                const bookingFields = Booking.getFieldNames();

                // Map fields to appropriate sub-objects
                Object.entries(parsed).forEach(([field, value]) => {
                    if (value === 'Not applicable' || value === 'Not specified') {
                        value = null;
                    }

                    if (value !== undefined && value !== null) {
                        if (clientFields.includes(field)) {
                            mapped.Client[field] = value;
                        } else if (bookingFields.includes(field)) {
                            mapped.Booking[field] = value;
                            // Convert numeric fields
                            if (['hourlyRate', 'flatRate', 'totalAmount'].includes(field)) {
                                mapped.Booking[field] = this.sanitizeCurrency(value);
                            } else if (field === 'duration') {
                                mapped.Booking[field] = parseFloat(value) || null;
                            }
                        }
                    }
                });

                // Ensure clientId is set from Client.name
                if (mapped.Client.name) {
                    mapped.Booking.clientId = mapped.Client.name;
                }

                // console.log('Final mapped object:', mapped);
                return mapped;
            }

            console.warn('No JSON object found in LLM response');
            return null;
        } catch (error) {
            console.error('Failed to parse LLM JSON response:', error);
            console.error('Raw content was:', content);
            return null;
        }
    }

    /**
     * Extract client data from current page
     * MUST return an array of client objects, even if only one client found
     * @returns {Array<Object>} Array of client objects [{name, email, phone, company, website, clientNotes}, ...]
     */
    async extractClientData() {
        throw new Error("extractClientData() must be implemented by subclass and return array");
    }

    /**
     * Check if current page is relevant for this parser
     * @returns {boolean} True if the current page can be parsed
     */
    checkPageMatch() {
        throw new Error("checkPageMatch() must be implemented by subclass");
    }

    /**
     * Initialize state with default values for this parser
     * @param {StateFactory.create()} state
     */
    initialize(state) {
        throw new Error("initialize() must be implemented by subclass");
    }

    /**
     * Parse the current page into the provided state
     * @param {StateFactory.create()} state
     */
    parse(state) {
        throw new Error("parse() must be implemented by subclass");
    }
    
  // ───────────────────────────────────────────────────────────────
  //  ONE GENERIC STATIC HELPER  (observer + polling + timeout)
  // ───────────────────────────────────────────────────────────────
  static waitForElement(selector, timeout = 15000, pollMs = 120) {
    return new Promise((resolve, reject) => {
      const test = () => document.querySelector(selector);
      if (test()) return resolve(true);

      const obs = new MutationObserver(() => { if (test()) done(true); });
      const poll = setInterval(() => { if (test()) done(true); }, pollMs);
      const to   = setTimeout(()   => done(false), timeout);

      function done(found) {
        clearInterval(poll);
        clearTimeout(to);
        obs.disconnect();
        return found ? resolve(true) : reject(new Error(
          `waitForElement timed-out (${timeout} ms) waiting for ${selector}`));
      }
      obs.observe(document.documentElement, {childList:true,subtree:true});
    });
  }

  // each subclass **must** implement:
  async waitUntilReady() { throw new Error('waitUntilReady() not implemented'); }

  /**
   * Conservative update - merge LLM results with existing state
   * Only fills in fields that are currently null/undefined/empty
   * Shared by all parsers to avoid duplication
   * @param {Object} llmResult - Parsed LLM response with Client/Booking data
   */
  _conservativeUpdate(llmResult) {
    const updateIfEmpty = (obj, prop, llmValue) => {
      const currentValue = obj[prop];
      if (llmValue && (currentValue === null || currentValue === undefined || String(currentValue).trim() === '')) {
        obj[prop] = llmValue;
      }
    };

    // Update Client fields (skip name/email if procedurally extracted)
    if (llmResult.Client) {
      Object.keys(llmResult.Client).forEach(key => {
        updateIfEmpty(this.STATE.Client, key, llmResult.Client[key]);
      });
    }

    // Update Booking fields
    if (llmResult.Booking) {
      Object.keys(llmResult.Booking).forEach(key => {
        updateIfEmpty(this.STATE.Booking, key, llmResult.Booking[key]);
      });
    }
  }

  /**
   * WEAK-IDENTITY OVERRIDE (2026-07-22, the "USU Events4 vs John Pangan" fix).
   *
   * When the procedurally-extracted identity is a shared/generic inbox
   * (Client._identityWeak, set by gmail_parser via IdentityFilter.isWeakIdentity),
   * the conservative merge above would lock the mailbox label in forever — the
   * real person only exists in the signature block, which only the LLM can read.
   * Here, and ONLY here, the LLM may replace name/email:
   *   - name:  must look like a real person (IdentityFilter.isPlausiblePersonName)
   *   - email: must appear VERBATIM in the source text (never trust an invented one)
   * The _identityWeak marker is always removed so it never persists into saves/UI.
   *
   * @param {Object} llmResult - Parsed LLM response with Client/Booking data
   * @param {string} sourceText - The thread/page text the LLM read
   */
  _applyWeakIdentityOverride(llmResult, sourceText) {
    const client = this.STATE && this.STATE.Client;
    if (!client) return;
    const weak = client._identityWeak === true;
    delete client._identityWeak;
    if (!weak || !llmResult || !llmResult.Client) return;

    const llmName = llmResult.Client.name;
    if (llmName && isPlausiblePersonName(llmName) &&
        String(llmName).trim().toLowerCase() !== String(client.name || '').trim().toLowerCase()) {
      console.log(`[Parser] weak-identity override: name "${client.name}" -> "${llmName}" (signature person)`);
      client.name = String(llmName).trim();
    }

    const llmEmail = llmResult.Client.email;
    if (llmEmail && sourceText &&
        String(sourceText).toLowerCase().includes(String(llmEmail).toLowerCase()) &&
        String(llmEmail).toLowerCase() !== String(client.email || '').toLowerCase() &&
        !isWeakIdentity(null, llmEmail)) {
      console.log(`[Parser] weak-identity override: email "${client.email}" -> "${llmEmail}" (verbatim in source)`);
      client.email = String(llmEmail).trim();
    }
  }

}

window.Parser = Parser;
window.PortalParser = Parser; // Backward compatibility alias

// Define comprehensive reserved names list at the top of function
const RESERVED_PATHS = [
  'home', 'explore', 'notifications', 'messages', 
  'search', 'settings', 'i', 'compose', 'admin', 
  'help', 'about', 'privacy', 'terms', 'downloads',
  'bookmarks', 'lists', 'topics', 'moments'
];



// these are general helper functions that can be
// used by all parsers


function extractMatches(text, regex, label) {
  const results = [];
  let match;

  while ((match = regex.exec(text)) !== null) {
    const value = match[0];

    if (value.length < 7) continue;

    if (label === 'phone') {
      const digits = value.replace(/\D/g, '');
      if (digits.length === 10) results.push(digits);
    } else {
      results.push(value.trim());
    }
  }

  return results;
}

function pruneShortLines(blob, minChars = 5) {
  const lines = blob.split(/\r?\n/);
  return lines.filter(line => line.trim().length >= minChars).join('\n');
}

export { Parser, Parser as PortalParser }; // Export both names for compatibility
