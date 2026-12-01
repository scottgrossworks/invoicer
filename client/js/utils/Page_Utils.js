/**
 * Page_Utils.js - Shared static utility methods for Page classes
 * Pure functions with no instance state dependency
 * Provides reusable functionality for email generation, LLM requests, and formatting
 */

import { ValidationUtils } from './ValidationUtils.js';
import { DateTimeUtils } from './DateTimeUtils.js';
import { loadConfig } from './ConfigLoader.js';
import { Parser } from '../parser/parser.js';
import { showToast, showLLMError } from '../logging.js';

export class PageUtils {

  /**
   * Send LLM request with standardized error handling
   * @param {string} prompt - The prompt to send to LLM
   * @returns {Promise<string|null>} Generated text or null on error
   */
  static async sendLLMRequest(prompt) {
    try {
      // ConfigLoader merges LLM_KEY.json into llm['api-key'] — a raw fetch of
      // leedz_config.json here shipped an EMPTY key and the request 401'd.
      const config = await loadConfig();

      if (!config.llm || !config.llm.baseUrl || !config.llm.endpoints) {
        console.error('[PageUtils] llm settings missing or invalid in leedz_config.json (baseUrl / endpoints)');
        showToast('LLM settings missing or invalid in leedz_config.json - check baseUrl and endpoints, then reload.', 'error');
        return null;
      }

      // Delegate to the Parser base-class helpers: they are the ONE place that
      // knows each provider's auth headers and response envelope (anthropic vs
      // openrouter). This method used to carry its own Anthropic-only copy and
      // silently broke when openrouter became the default (2026-08-11).
      const response = await Parser.prototype._sendLLMRequest(config.llm, prompt);

      if (!response?.ok) {
        const status = response?.status ?? 'no response';
        const message = response?.error?.message ||
          (typeof response?.error === 'string' ? response.error : '') || '';
        console.error(`[PageUtils] LLM request failed (${status}): ${message}`);
        showLLMError(response);
        return null;
      }

      const text = Parser.prototype._extractLLMText(config.llm, response);
      if (!text) {
        console.error('[PageUtils] LLM response had no completion text');
        showToast('AI returned an unusable response - press Write to try again.', 'error');
        return null;
      }
      return text;

    } catch (error) {
      console.error('Exception in sendLLMRequest:', error);
      return null;
    }
  }


/**
 * Strips non-numeric characters ('$', 'hours', etc.)
 * Parses values as floats
 * Multiplies them
 * Returns formatted result
 * Each page would call it from their existing event handlers with their own guard logic.
 */

  static calculateAmount(hourlyRateValue, durationValue) {
  // Strip formatting and parse
  const rate = parseFloat(String(hourlyRateValue).replace(/[$,]/g, '')) || 0;
  const hours = parseFloat(String(durationValue).replace(/\s*hours\s*/i, '')) || 0;
  
  if (rate <= 0 || hours <= 0) return null;

  return rate * hours;
  }


  // validateAndCorrectDates() was removed (U11). It silently rolled "past" dates into a
  // guessed year - exactly the hidden mutation that produced wrong bookings - and it was
  // dead for the parser shape anyway (it read a flat parsedData.startDate, but parsers pass
  // nested {Client, Booking:{...}}). Replaced by source-evidence verification in
  // client/js/utils/DateEvidence.js (verifyBookingExtraction), wired into the parsers.


  /**
   * Extract business config fields from state
   * @param {object} config - Config object from state
   * @returns {object} Extracted business fields
   */
  static extractBusinessInfo(config) {
    return {
      businessName: config.companyName || 'My Business',
      businessEmail: config.companyEmail || '',
      businessPhone: config.companyPhone || '',
      businessWebsite: config.logoUrl || '',
      contactHandle: config.contactHandle || '',
      businessDescription: config.businessDescription || '',
      servicesPerformed: config.servicesPerformed || ''
    };
  }

  /**
   * Build formatted signature block, skipping empty fields
   * @param {object} businessInfo - Business information from extractBusinessInfo()
   * @param {string} userName - User's name (e.g., "Scott")
   * @returns {string} Formatted signature with conditional fields
   */
  static buildSignatureBlock(businessInfo, userName = '') {
    const lines = [];

    if (userName) lines.push(userName);
    if (businessInfo.businessName) lines.push(businessInfo.businessName);
    if (businessInfo.contactHandle) lines.push(businessInfo.contactHandle);
    if (businessInfo.businessPhone) lines.push( ValidationUtils.formatPhoneForDisplay(businessInfo.businessPhone));

    return lines.join('\n');
  }

  /**
   * PROCEDURAL DASH FILTER - the hard backstop behind the prompt's no-dash rule
   * (prompt prose alone is advisory; models ignore it). Replaces em dashes,
   * en dashes, double hyphens, and spaced single hyphens used as sentence
   * breaks ("word - word") with a comma. Hyphenated words (well-known),
   * phone numbers (310-980-1421), and time ranges (6PM - 10PM) are untouched.
   * @param {string} text - LLM output
   * @returns {string} text with banned dashes replaced
   */
  static stripBannedDashes(text) {
    if (!text) return text;
    return String(text)
      // Unicode hyphens (U+2010 HYPHEN, U+2011 NON-BREAKING HYPHEN) are REAL
      // hyphens, not sentence breaks - models emit them in compounds like
      // "social-media". Keep the hyphen, just make it plain ASCII so mail
      // clients cannot mangle it. Runs first so a SPACED one still becomes a
      // comma via the rule below.
      .replace(/[‐‑]/g, '-')
      // Any width of dash used as punctuation -> comma (em, en, figure, bar).
      .replace(/\s*[‒–—―]\s*/g, ', ')
      .replace(/\s*--+\s*/g, ', ')
      .replace(/(?<=[A-Za-z])\s+-\s+(?=[A-Za-z])/g, ', ');
  }

  /**
   * Build conditional field warning for LLM prompts
   * @returns {string} Warning about skipping empty fields
   */
  static getConditionalFieldWarning() {
    return `IMPORTANT: Only include signature lines that have actual values. For example:
- If Website is empty: skip that line entirely
- If Handle is empty: skip that line entirely
- If Phone is empty: skip that line entirely
Never output empty lines for missing fields.`;
  }

  /**
   * Sync endDate to startDate. All gigs are 1-day events — endDate is never
   * shown in the UI and always mirrors startDate. Called whenever startDate changes.
   * @param {string} startDateISO - ISO format date string
   * @param {object} state - State object with Booking property
   * @param {string} endDateSelector - CSS selector for endDate input (hidden, updated silently)
   */
  static autoCompleteEndDate(startDateISO, state, endDateSelector) {
    // Always sync endDate to startDate (all gigs are 1-day events)
    state.Booking.endDate = startDateISO;

    // Update the endDate input field display
    const endDateInput = document.querySelector(endDateSelector);
    if (endDateInput) {
      endDateInput.value = DateTimeUtils.formatDateForDisplay(startDateISO);
    }
  }

  /**
   * Save client and booking data to database via state.save()
   * Shared save logic for ClientCapture and Responder pages
   *
   * @param {object} state - State object with Client/Booking/Clients/Config properties
   * @param {object} options - Configuration options
   * @param {boolean} options.includeBooking - Whether to save Booking data (default: false)
   * @param {boolean} options.multiClient - Whether saving multiple clients (default: false)
   * @param {function} options.showToast - Toast notification function (msg, type)
   * @param {function} options.log - Logging function
   * @returns {Promise<{success: boolean, count: number, error?: string}>}
   */
  static async saveClientData(state, options = {}) {
    const {
      includeBooking = false,
      multiClient = false,
      showToast = () => {},
      log = () => {}
    } = options;

    try {
      let clientsToSave = [];

      if (multiClient) {
        // Multi-client mode (ClientCapture)
        clientsToSave = state.Clients.filter(clientData => {
          return clientData !== null &&
                 !(ValidationUtils.isEmpty(clientData.name) &&
                   ValidationUtils.isEmpty(clientData.email) &&
                   ValidationUtils.isEmpty(clientData.phone) &&
                   ValidationUtils.isEmpty(clientData.company) &&
                   ValidationUtils.isEmpty(clientData.clientNotes));
        });
      } else {
        // Single client mode (Responder, Book, etc.)
        const clientData = state.Client;

        // Check if client has any meaningful data
        const hasData = !(ValidationUtils.isEmpty(clientData.name) &&
                         ValidationUtils.isEmpty(clientData.email) &&
                         ValidationUtils.isEmpty(clientData.phone) &&
                         ValidationUtils.isEmpty(clientData.company) &&
                         ValidationUtils.isEmpty(clientData.clientNotes));

        if (hasData) {
          clientsToSave = [clientData];
        }
      }

      if (clientsToSave.length === 0) {
        showToast('No data to save (all fields empty)', 'warning');
        log('Save skipped - no data');
        return { success: false, count: 0, error: 'No data to save' };
      }

      // Filtering shifts array indices - keep bookingOwnerIndex pointed at the
      // same client object (fall back to 0 if the owner was filtered out)
      const owner = state.Clients[state.bookingOwnerIndex];
      state.setClients(clientsToSave);
      state.bookingOwnerIndex = Math.max(0, clientsToSave.indexOf(owner));

      // Clear or preserve Booking based on includeBooking flag
      if (!includeBooking) {
        state.Booking = {};
      }

      // Clear Config (never save from these pages)
      state.Config = {};

      // Save - state.save() loops through Clients array internally
      await state.save();

      // Return success
      const count = clientsToSave.length;
      const msg = `Successfully saved ${count} client${count > 1 ? 's' : ''}`;
      showToast(msg, 'success');
      log(msg);

      return { success: true, count };

    } catch (error) {
      console.error('Error saving client data:', error);
      showToast(`Save failed: ${error.message}`, 'error');
      return { success: false, count: 0, error: error.message };
    }
  }
}
