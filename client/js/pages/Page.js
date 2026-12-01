/**
 * Page - Abstract base class for all sidebar pages
 * Provides common lifecycle methods and shared functionality
 *
 * Subclasses must implement:
 * - initialize()
 * - onShow()
 * - updateFromState(state)
 * - clear()
 */

import { getParsers } from '../provider_registry.js';
import { mergePageData } from '../state.js';
import { log, logError, showToast } from '../logging.js';
import { isBusinessIdentity } from '../utils/IdentityFilter.js';

export class Page {

  /**
   * Constructor
   * @param {string} pageName - Name of the page (e.g., 'book', 'share')
   * @param {object} state - Reference to global state object
   * @param {object} leedzConfig - Optional reference to leedz_config.json (for pages that need it)
   */
  constructor(pageName, state, leedzConfig = null) {
    if (new.target === Page) {
      throw new TypeError('Cannot construct Page instances directly - must extend Page');
    }
    this.pageName = pageName;
    this.state = state;
    this.leedzConfig = leedzConfig;

    // Bookings cache for cycling through multiple bookings from DB
    this.bookingsCache = [];
    this.currentBookingIndex = 0;
  }

  /**
   * Initialize page (called once on app startup)
   * Subclasses should override to set up UI elements, event handlers, etc.
   */
  async initialize() {
    throw new Error('initialize() must be implemented by subclass');
  }

  /**
   * Template method: Called when page becomes visible
   * Default implementation - just calls onShowImpl()
   * DataPage subclasses override with full workflow
   * Startup page uses this default (synchronous, non-blocking)
   */
  async onShow() {
    // Do NOT await onShowImpl() - let it return immediately
    // This allows Startup page to render instantly
    this.onShowImpl();
  }

  /**
   * Page-specific rendering logic
   * Subclasses MUST override this instead of onShow()
   */
  async onShowImpl() {
    throw new Error('onShowImpl() must be implemented by subclass');
  }


  /**
   * Called when page is hidden (optional)
   * Subclasses can override to cleanup, save state, etc.
   */
  async onHide() {
    // Default: no-op
  }

  /**
   * Update UI from state changes
   * @param {object} state - Updated state object
   */
  updateFromState(state) {
    throw new Error('updateFromState() must be implemented by subclass');
  }

  /**
   * Clear/reset page to initial state
   */
  clear() {
    throw new Error('clear() must be implemented by subclass');
  }

  /**
   * Get the DOM element for this page
   * @returns {HTMLElement} Page container element
   */
  getPageElement() {
    return document.getElementById(`page-${this.pageName}`);
  }

  /**
   * Get action buttons config for this page
   * @returns {Array|null} Array of button configs or null if no buttons
   */
  getActionButtons() {
    // Default: no buttons
    // Subclasses can override to provide buttons
    return null;
  }

  /**
   * Show loading spinner for this page
   */
  showLoadingSpinner() {
    const pageElement = this.getPageElement();
    if (!pageElement) return;

    const spinner = pageElement.querySelector('.loading-spinner');
    const displayWin = pageElement.querySelector('.display-win');

    if (spinner && displayWin) {
      displayWin.classList.add('loading');
      spinner.style.display = 'block';

      // Hide main content if it exists
      const table = pageElement.querySelector('.booking-table, .client-table');
      if (table) {
        table.style.display = 'none';
      }
    }
  }

  /**
   * Hide loading spinner for this page
   */
  hideLoadingSpinner() {
    const pageElement = this.getPageElement();
    if (!pageElement) return;

    const spinner = pageElement.querySelector('.loading-spinner');
    const displayWin = pageElement.querySelector('.display-win');

    if (spinner && displayWin) {
      displayWin.classList.remove('loading');
      spinner.style.display = 'none';

      // Show main content if it exists
      const table = pageElement.querySelector('.booking-table, .client-table');
      if (table) {
        table.style.display = 'table';
      }
    }
  }

  /**
   * Cycle to next booking in cache, or re-parse if cache exhausted
   * This is called when user clicks Reload button
   */
  async cycleNextBooking() {
    // If no cache, just reload normally (force full parse, skip DB check)
    if (this.bookingsCache.length === 0) {
      // console.log('No bookings cache, performing full reload');
      return await this.reloadParser({ forceFullParse: true });
    }

    // If more bookings available in cache
    if (this.currentBookingIndex < this.bookingsCache.length - 1) {
      this.currentBookingIndex++;
      this.loadBookingFromCache(this.currentBookingIndex);

      // Show toast indicating position
      const position = this.currentBookingIndex + 1;
      const total = this.bookingsCache.length;
      showToast(`Showing booking ${position} of ${total}`, 'info');

      // console.log(`Loaded booking ${position} of ${total} from cache`);
    } else {
      // Cache exhausted, clear and re-parse (force full parse, skip DB check)
      // console.log('All cached bookings shown, re-parsing page...');
      this.clearBookingsCache();
      await this.reloadParser({ forceFullParse: true });
    }
  }

  /**
   * Load booking from cache at specified index
   * @param {number} index - Index in bookingsCache array
   */
  loadBookingFromCache(index) {
    if (index >= 0 && index < this.bookingsCache.length) {
      const booking = this.bookingsCache[index];

      // Populate Booking state from cached booking
      Object.assign(this.state.Booking, {
        id: booking.id,
        clientId: booking.clientId,
        title: booking.title,
        description: booking.description,
        notes: booking.notes,
        location: booking.location,
        startDate: booking.startDate,
        endDate: booking.endDate,
        startTime: booking.startTime,
        endTime: booking.endTime,
        duration: booking.duration,
        hourlyRate: booking.hourlyRate,
        flatRate: booking.flatRate,
        totalAmount: booking.totalAmount,
        status: booking.status,
        source: booking.source
      });

      // Mark as from cache for potential UI indicators
      this.state.Booking._fromCache = true;

      // Update UI
      this.updateFromState(this.state);

      // console.log('Loaded booking from cache:', booking.title);
    }
  }

  /**
   * Clear bookings cache
   */
  clearBookingsCache() {
    this.bookingsCache = [];
    this.currentBookingIndex = 0;
    // console.log('Bookings cache cleared');
  }

  /**
   * Store bookings in cache and load first one
   * @param {Array} bookingsArray - Array of booking objects from DB
   */
  populateBookingsCache(bookingsArray) {
    if (bookingsArray && bookingsArray.length > 0) {
      this.bookingsCache = bookingsArray;
      this.currentBookingIndex = 0;
      this.loadBookingFromCache(0);

      if (bookingsArray.length > 1) {
        // console.log(`Stored ${bookingsArray.length} bookings in cache`);
        showToast(`Found ${bookingsArray.length} bookings for this client`, 'info');
      }
    }
  }

  /**
   * Reload and run parsers for current page context
   * NEW PIPELINE:
   * 1. Quick extract identity (name/email)
   * 2. Search DB for existing client/booking
   * 3. If found: use DB data (green table), skip full parse
   * 4. If not found: do full parse (procedural + LLM)
   *
   * @param {Object} options - Optional configuration
   * @param {boolean} options.forceFullParse - If true, skip DB check and always do full parse
   */
  async reloadParser(options = {}) {
    // Set when the parse could not complete: nothing parseable open, or a
    // user-actionable LLM failure (out of credits, bad key, rate limit).
    // Returned to the caller so fullParse() can report failure instead of
    // claiming success - a hardcoded success:true is what produced a green
    // "Page parsed successfully" over an empty form (2026-08-11).
    // Shape: { error: <user-facing text>, severity: 'warning' | 'error' }
    let failure = null;

    try {
      // Clear bookings cache when doing full reload
      this.clearBookingsCache();

      // Skip spinner management if called from DataPage (it manages spinner)
      if (!options.forceFullParse) {
        this.showLoadingSpinner();
      }

      // Get current tab URL and tabId (timeout-guarded: a dead MV3 worker must
      // not hang the spinner here either).
      const { url, tabId } = await new Promise(resolve => {
        let done = false;
        const fin = (v) => { if (!done) { done = true; resolve(v); } };
        const t = setTimeout(() => fin({}), 10000);
        chrome.runtime.sendMessage({ type: 'leedz_get_tab_url' }, (r) => {
          clearTimeout(t);
          fin(chrome.runtime.lastError ? {} : (r || {}));
        });
      });

      if (!url || !tabId) {
        log('Cannot auto-detect page data');
        log('No page detected');
        return;
      }

      const parsers = await getParsers();

      let matched = false;
      for (const p of parsers) {
        try {
          // Check if parser matches this URL
          if (p.checkPageMatch && await p.checkPageMatch(url)) {

            // STEP 1: Quick identity extraction (name/email only)
            // NOTE: This is optional - if parser doesn't support quickExtractIdentity, skip it
            // SKIP this step if forceFullParse is true (reload button clicked)
            let dbClient = null;
            if (!options.forceFullParse) {
              try {
                // log('Extracting identity...');
                const identityResponse = await new Promise(resolve => {
                  chrome.tabs.sendMessage(tabId, {
                    type: 'leedz_extract_identity'
                  }, resolve);
                });

                if (identityResponse?.ok && identityResponse?.identity) {
                  const identity = identityResponse.identity;
                  // console.log('Identity extracted:', identity);
                  
                  // STEP 2: Search DB if we have identity data
                  if (window.DB_LAYER && (identity.email || identity.name) &&
                      !isBusinessIdentity(identity, this.state.BusinessIdentity)) {
                    // log('Searching database...');
                    dbClient = await window.DB_LAYER.searchClient(identity.email, identity.name);
                    // console.log('DB search result:', dbClient);
                  } else {
                    if (!window.DB_LAYER) {
                      // console.log('DB_LAYER not available - skipping DB search');
                    } else {
                      // console.log('No identity data - skipping DB search');
                    }
                  }
                }
              } catch (identityError) {
                // Identity extraction failed - this is OK, just skip DB search
                // console.log('Identity extraction not supported by this parser - skipping DB search');
              }
            } else {
              // console.log('Force full parse enabled - skipping DB check');
            }

            // STEP 3: If found in DB, use that data and skip full parse
            if (dbClient) {
              // log('Client found in database!');
              // console.log('Using DB client data:', dbClient);

              // Clear state first
              this.state.clear();

              // Populate client data from DB
              Object.assign(this.state.Client, {
                name: dbClient.name,
                email: dbClient.email,
                phone: dbClient.phone,
                company: dbClient.company,
                website: dbClient.website,
                clientNotes: dbClient.clientNotes
              });

              // Set flag for green table styling
              this.state.Client._fromDB = true;

              // STEP 3.5: Fetch booking(s) associated with this client
              try {
                // log('Fetching bookings for client...');
                const bookingsUrl = `${window.DB_LAYER.baseUrl}/bookings?clientId=${dbClient.id}`;
                // console.log('Fetching bookings from:', bookingsUrl);

                const bookingsResponse = await fetch(bookingsUrl);
                if (bookingsResponse.ok) {
                  const bookings = await bookingsResponse.json();
                  // console.log('Bookings found:', bookings);

                  if (bookings && bookings.length > 0) {
                    // NEW: Store ALL bookings in cache and load first one
                    this.populateBookingsCache(bookings);
                    //  log(`Cached ${bookings.length} booking(s)`);
                  } else {
                    // console.log('No bookings found for this client');
                    // Still update UI with client data only
                    this.updateFromState(this.state);
                  }
                } else {
                  console.warn('Failed to fetch bookings:', bookingsResponse.status);
                  // Still update UI with client data only
                  this.updateFromState(this.state);
                }
              } catch (bookingError) {
                console.error('Error fetching bookings:', bookingError);
                // Continue anyway - we have client data
                this.updateFromState(this.state);
              }

              // log('Loaded from database');
              matched = true;
              break; // Done - skip full parse
            }

            // STEP 4: Not in DB - do full parse (procedural + LLM)
            // log('Client not in database - parsing page...');

            // If forceFullParse (reload button), prepare state for fresh booking data
            if (options.forceFullParse) {
              // Preserve client name/email if they came from DB
              const preservedName = this.state.Client._fromDB ? this.state.Client.name : null;
              const preservedEmail = this.state.Client._fromDB ? this.state.Client.email : null;
              const preservedFromDB = this.state.Client._fromDB;

              // Clear booking data to get fresh parse
              this.state.Booking = {};

              // Clear client data except name/email if from DB
              this.state.Client = {};
              if (preservedFromDB) {
                this.state.Client.name = preservedName;
                this.state.Client.email = preservedEmail;
                this.state.Client._fromDB = preservedFromDB;
                // console.log('Preserved DB client identity for reload:', { name: preservedName, email: preservedEmail });
              }
            }

            // Initialize state with parser defaults
            if (p.initialize) {
              await p.initialize(this.state);
            }

            // Full parse with LLM
            await new Promise((resolve) => {
              // HANG BACKSTOP: the response callback fires only if the content
              // script replies AND the message port survives. MV3 can tear down
              // the port (worker cycling), and then this callback NEVER fires --
              // the spinner spun forever (the 6-month "Processing..." bug). A
              // timeout + lastError check guarantee this Promise always settles.
              let settled = false;
              const finish = () => { if (!settled) { settled = true; resolve(); } };
              const timer = setTimeout(() => {
                logError('Parse timed out - no reply from page after 150s');
                failure = { error: 'Parse timed out. Click reload to try again.', severity: 'error' };
                finish();
              }, 150000);
              chrome.tabs.sendMessage(tabId, {
                type: 'leedz_parse_page',
                parser: p.name,
                state: this.state.toObject()
              }, (response) => {
                clearTimeout(timer);
                if (chrome.runtime.lastError) {
                  logError('Parse message failed:', chrome.runtime.lastError.message);
                  failure = { error: 'Could not reach the page. Reload Gmail and try again.', severity: 'error' };
                  finish();
                  return;
                }
                if (response?.ok && response?.data) {
                  // Store parser data with timestamp for tracking
                  const parserTimestamp = Date.now();
                  this.state._parserTimestamp = parserTimestamp;

                  // Merge parsed data into state's sub-objects
                  mergePageData(this.state, response.data);

                  // Update UI from state (skip if forceFullParse - DataPage handles rendering)
                  if (!options.forceFullParse) {
                    this.updateFromState(this.state);
                  }

                  finish();
                } else if (response?.error === 'NO_THREAD_OPEN') {
                  // No thread open (inbox/list view, or the user just switched
                  // pages). This is a NORMAL state, NOT an error - say nothing.
                  // The blank form is the feedback; a toast here is noise.
                  // error:null keeps DataPage silent (it only toasts a truthy
                  // error) while still reporting the parse as failed, so the
                  // green "Page parsed successfully" cannot fire over a blank form.
                  failure = { error: null, severity: null };
                  this.state.clear();
                  this.clearBookingsCache();
                  if (!options.forceFullParse) {
                    this.updateFromState(this.state);
                  }
                  log('No conversation open - form cleared');
                  finish();
                } else if (String(response?.error || '').startsWith('LLM_ERROR:')) {
                  // The AI refused or could not be reached (out of credits, bad
                  // key, rate limit). The parser already built the friendly,
                  // actionable text - surface it verbatim as a RED toast.
                  failure = {
                    error: String(response.error).slice('LLM_ERROR:'.length),
                    severity: 'error'
                  };
                  log('AI request failed - see the message above');
                  finish();
                } else {
                  logError(`Parser ${p.name} failed:`, response?.error || 'Unknown error');
                  finish(); // Still resolve even on failure
                }
              });
            });

            matched = true;
            break;
          }
        } catch (e) {
          // Parser failed - expected on non-supported pages, not worth logging per-attempt
          // console.log(`Parser ${p.name} check failed (expected on non-supported pages):`, e.message);
        }
      }

      if (!matched) {
        // No parser matched - this is normal on non-supported pages
        log('Warning: No parser available for this page');
      }
    } catch (error) {
      // Unexpected error in reloadParser itself
      console.log('Parser initialization error:', error.message);
      log('Parser unavailable');
    } finally {
      // Skip spinner management if called from DataPage (it manages spinner)
      if (!options.forceFullParse) {
        this.hideLoadingSpinner();
      }
    }

    return failure ? { failed: true, ...failure } : { failed: false };
  }

  /**
   * Open PDF settings page (shared across all pages)
   * Subclasses can override if they need custom settings behavior
   */
  async openSettings() {
    try {
      // Save current state if it has valid client data
      if (this.state.Client.name && this.state.Client.name.trim() !== '') {
        await this.state.save();
      }

      // Dynamic import of PDF settings - use absolute path from extension root
      const settingsUrl = chrome.runtime.getURL('js/settings/PDF_settings.js');
      const { default: PDF_settings } = await import(settingsUrl);
      const pdfSettings = new PDF_settings(this.state);
      await pdfSettings.open();

    } catch (error) {
      console.error('Failed to open settings:', error);
      // Import showToast if available
      if (typeof showToast !== 'undefined') {
        showToast('Settings error', 'error');
      }
    }
  }

  /**
   * Populate special info textarea section (shared pattern)
   * @param {string} textareaId - ID of the textarea element
   */
  populateSpecialInfoSection(textareaId) {
    const textarea = document.getElementById(textareaId);
    if (!textarea) return;

    textarea.value = this.specialInfo || '';

    // Wire up input handler if not already done
    if (!textarea.dataset.handlerWired) {
      textarea.addEventListener('input', (e) => {
        this.specialInfo = e.target.value;
      });
      textarea.dataset.handlerWired = 'true';
    }
  }
}
