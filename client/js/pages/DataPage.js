/**
 * DataPage - Base class for pages with Client/Booking data
 * Implements universal workflow with early exits:
 * 1. Load STATE from cache
 * 2. If STATE has name/email → search DB → if found, render green and STOP
 * 3. If STATE exists but no DB match → render STATE and STOP
 * 4. No STATE → prelim parse for identity (name/email only)
 * 5. Prelim parse found identity → search DB → if found, render green and STOP
 * 6. No DB match → run full LLM parse and render result
 *
 * Subclasses: Book, Share, Write
 */

import { Page } from './Page.js';
import { log, logError, showToast } from '../logging.js';
import { isBusinessIdentity } from '../utils/IdentityFilter.js';

export class DataPage extends Page {

  constructor(pageName, state, leedzConfig = null) {
    super(pageName, state, leedzConfig);
    if (new.target === DataPage) {
      throw new TypeError('Cannot construct DataPage instances directly - must extend DataPage');
    }
    // DataPage manages its own button visibility in sync with spinner
    this.managesOwnButtons = true;
  }

  /**
   * Universal workflow for data pages - with early exits
   * Template method - calls hooks that subclasses override
   */
  async onShow() {
    try {
      // STAGE 0: Clear all UI content, show ONLY spinner
      this.clearPageUI();
      this.showLoadingSpinner();

      // STAGE 1: What is on the page? ONE round trip, reused by the STATE
      // validation and DB lookup below (it used to be fetched twice).
      const pageIdentity = await this.quickExtractIdentity();

      // Nothing parseable open - the Gmail inbox/list view, or the user opened
      // this page BEFORE clicking a message. Blank the form and stop: the
      // auto-parser is simply skipped. Must happen BEFORE the cached-STATE
      // stages below, which would otherwise render the PREVIOUS thread's
      // client (and a "Client Found in Database" toast) on a page the user is
      // not looking at. This is a normal state, not an error - no toast.
      if (pageIdentity?.noThread) {
        this.state.clear();
        await this.renderFromState(null);
        this.showPageUI();
        log('No conversation open - nothing to parse');
        return;
      }

      // The sender shown is the SELLER (e.g. details emailed to self, or the
      // seller's own message on top): that identity is never the client, so
      // skip the cache + DB shortcuts (they matched the seller's own email to a
      // bad record) and let the full parse find the real client.
      const sellerOnPage = !!pageIdentity && isBusinessIdentity(pageIdentity, this.state.BusinessIdentity);

      // STAGE 2: Load STATE from chrome cache
      const stateData = sellerOnPage ? null : await this.loadStateFromCache();

      // STAGE 3: If STATE has name/email, validate against page and search DB
      if (stateData?.Client?.name || stateData?.Client?.email) {
        log('STATE found in cache');

        if (pageIdentity?.name || pageIdentity?.email) {
          // Compare STATE name/email to page name/email
          const stateNameMatch = stateData.Client.name && pageIdentity.name &&
                                 stateData.Client.name.toLowerCase().includes(pageIdentity.name.toLowerCase());
          const stateEmailMatch = stateData.Client.email && pageIdentity.email &&
                                  stateData.Client.email.toLowerCase() === pageIdentity.email.toLowerCase();

          if (!stateNameMatch && !stateEmailMatch) {
            // STATE is STALE - does not match page - SKIP to fresh parse
            log('STATE is stale (name/email mismatch) - forcing fresh parse');
            // Fall through to STAGE 3
          } else {
            // STATE matches page - proceed with DB search
            const dbData = await this.searchDB(stateData);

            if (dbData) {
              // CLIENT FOUND IN DB - RENDER GREEN AND STOP
              log('Client found in database from STATE');
              await this.renderFromDB(dbData);
              showToast('Client Found in Database', 'info');
              this.showPageUI();
              return; // EARLY EXIT
            }

            // DB search failed, but we have valid STATE data - render it and STOP
            log('No DB match - rendering STATE data');
            await this.renderFromState(stateData);
            this.showPageUI();
            return; // EARLY EXIT
          }
        } else {
          // Could not extract page identity - try DB search anyway
          const dbData = await this.searchDB(stateData);

          if (dbData) {
            // CLIENT FOUND IN DB - RENDER GREEN AND STOP
            log('Client found in database from STATE');
            await this.renderFromDB(dbData);
            showToast('Client Found in Database', 'info');
            this.showPageUI();
            return; // EARLY EXIT
          }

          // DB search failed, but we have STATE data - render it and STOP
          log('No DB match - rendering STATE data');
          await this.renderFromState(stateData);
          this.showPageUI();
          return; // EARLY EXIT
        }
      }

      // STAGE 4: No usable STATE - if the page gave us a name/email, search DB
      // (pageIdentity was already fetched in STAGE 1)
      if (!sellerOnPage && (pageIdentity?.name || pageIdentity?.email)) {
        // Create temp state data for DB search
        const tempStateData = {
          Client: {
            name: pageIdentity.name || '',
            email: pageIdentity.email || ''
          }
        };

        const dbData = await this.searchDB(tempStateData);

        if (dbData) {
          // CLIENT FOUND IN DB - RENDER GREEN AND STOP
          await this.renderFromDB(dbData);
          showToast('Client Found in Database', 'info');
          this.showPageUI();
          return; // EARLY EXIT
        }
      }

      // STAGE 5: Not found in DB - do full LLM parse
      const parseResult = await this.fullParse();

      if (parseResult?.success) {
        // STAGE 5a: Search DB with parsed client data
        const dbData = await this.searchDB(parseResult.data);

        // STAGE 5b: Render DB data if found, else parsed data
        if (dbData) {
          await this.renderFromDB(dbData);
          showToast('Client Found in Database', 'info');
        } else {
          await this.renderFromParse(parseResult);
          showToast('Page parsed successfully', 'success');
        }
      } else {
        // Parse failed - render blank
        await this.renderFromState(null);
        if (parseResult?.error) {
          // severity: 'error' (red) for an AI failure the user must act on
          // (out of credits, bad key); 'warning' (yellow) for benign states
          // like no thread open.
          showToast(parseResult.error, parseResult.severity || 'warning');
        }
      }

      // STAGE 6: Show UI elements (buttons, headers, etc)
      this.showPageUI();

    } catch (error) {
      console.error('DataPage workflow error:', error);
      logError('Page load failed:', error);

      // Render blank on error
      await this.renderFromState(null);
      this.showPageUI();
    } finally {
      this.hideLoadingSpinner();
    }
  }

  /**
   * HOOK: Clear all page UI content (except spinner)
   * Hides ALL UI elements: tables, buttons, action bar
   * ONLY spinner should be visible
   */
  clearPageUI() {
    const pageElement = this.getPageElement();
    if (!pageElement) return;

    // Hide section header (reload button, add button, etc)
    const sectionHeader = pageElement.querySelector('.section-header');
    if (sectionHeader) {
      sectionHeader.style.display = 'none';
    }

    // Hide display-win content (don't delete - just hide)
    const displayWin = pageElement.querySelector('.display-win');
    if (displayWin) {
      // Hide all children except spinner
      Array.from(displayWin.children).forEach(child => {
        if (!child.classList.contains('loading-spinner')) {
          child.style.display = 'none';
        }
      });
    }

    // Hide action buttons container
    const actionButtons = document.getElementById('action-buttons');
    if (actionButtons) {
      actionButtons.style.display = 'none';
    }

    // Hide all page-specific button wrappers (DataPage owns button lifecycle)
    const wrapperIds = ['book-buttons', 'write-buttons', 'share-buttons'];
    wrapperIds.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = 'none';
    });

  }

  /**
   * Show page UI elements after rendering
   * Called after render() completes
   */
  showPageUI() {
    const pageElement = this.getPageElement();
    if (!pageElement) return;

    // Show section header
    const sectionHeader = pageElement.querySelector('.section-header');
    if (sectionHeader) {
      sectionHeader.style.display = 'flex';
    }

    // Show display-win content (unhide what clearPageUI hid)
    const displayWin = pageElement.querySelector('.display-win');
    if (displayWin) {
      Array.from(displayWin.children).forEach(child => {
        if (!child.classList.contains('loading-spinner')) {
          child.style.display = '';
        }
      });
    }

    // Show action buttons
    const actionButtons = document.getElementById('action-buttons');
    if (actionButtons) {
      actionButtons.style.display = 'flex';
    }

    // Show page-specific buttons (DataPage owns button lifecycle)
    if (window.updateActionButtons) {
      window.updateActionButtons(this);
    }

  }

  /**
   * HOOK: Load STATE from chrome storage
   * @returns {Object|null} State data or null
   */
  async loadStateFromCache() {
    try {
      // Load state from database
      await this.state.load();

      // Check if we have meaningful data
      const hasClientData = this.state.Client?.name || this.state.Client?.email;
      const hasBookingData = this.state.Booking?.title || this.state.Booking?.startDate;

      if (hasClientData || hasBookingData) {
        return this.state.toObject();
      }

      return null;
    } catch (error) {
      console.warn('Failed to load state from cache:', error);
      return null;
    }
  }

  /**
   * HOOK: Search database by name/email
   * @param {Object} stateData - Current state data
   * @returns {Object|null} DB client data or null
   */
  async searchDB(stateData) {
    if (!window.DB_LAYER) {
      // console.log('DB_LAYER not available - skipping DB search');
      return null;
    }

    if (!stateData?.Client?.email && !stateData?.Client?.name) {
      // console.log('No email/name in STATE - skipping DB search');
      return null;
    }

    // Never look up the seller's own identity as a client.
    if (isBusinessIdentity(stateData.Client, this.state.BusinessIdentity)) {
      return null;
    }

    try {
      const dbClient = await window.DB_LAYER.searchClient(
        stateData.Client.email,
        stateData.Client.name
      );

      if (dbClient) {
        // Fetch bookings for this client
        const bookingsUrl = `${window.DB_LAYER.baseUrl}/bookings?clientId=${dbClient.id}`;
        const bookingsResponse = await fetch(bookingsUrl);

        if (bookingsResponse.ok) {
          const bookings = await bookingsResponse.json();
          // Sort newest first — createBooking creates duplicates when location is null,
          // so [0] must always be the most recently saved booking
          dbClient.bookings = (bookings || []).sort((a, b) =>
            new Date(b.createdAt) - new Date(a.createdAt)
          );
        }

        return dbClient;
      }

      return null;
    } catch (error) {
      // Server not running - fail silently and continue
      if (error.message === 'SERVER_NOT_RUNNING') {
        // console.log('Database not available for client lookup');
        return null;
      }
      console.error('DB search error:', error);
      return null;
    }
  }

  /**
   * HOOK: Quick identity extraction (name/email only)
   * @returns {Object|null} { name, email }, or { noThread: true } when there is
   *   nothing parseable open (Gmail inbox/list view), or null when identity
   *   simply could not be read. The caller MUST treat noThread differently:
   *   null may fall back to cached STATE, noThread must blank the form.
   */
  async quickExtractIdentity() {
    try {
      // Get current tab
      const { url, tabId } = await new Promise(resolve => {
        chrome.runtime.sendMessage({ type: 'leedz_get_tab_url' }, resolve);
      });

      if (!url || !tabId) return null;

      // Send message to content script
      const response = await new Promise(resolve => {
        chrome.tabs.sendMessage(tabId, {
          type: 'leedz_extract_identity'
        }, resolve);
      });

      if (response?.ok && response?.identity) {
        return response.identity;
      }

      if (response?.error === 'NO_THREAD_OPEN') {
        return { noThread: true };
      }

      return null;
    } catch (error) {
      // console.log('Quick identity extraction failed:', error.message);
      return null;
    }
  }


  /**
   * HOOK: Run full parse (LLM extraction)
   * Subclasses must implement
   * @returns {Promise<Object>} { success: boolean, data: Object, error: string }
   */
  async fullParse() {
    throw new Error('fullParse() must be implemented by subclass');
  }

  /**
   * HOOK: Render data from STATE cache
   * Subclasses must implement
   * @param {Object} stateData - State data to render
   */
  async renderFromState(stateData) {
    throw new Error('renderFromState() must be implemented by subclass');
  }

  /**
   * HOOK: Render data from database (with green styling)
   * Subclasses must implement
   * @param {Object} dbData - Database client/booking data
   */
  async renderFromDB(dbData) {
    throw new Error('renderFromDB() must be implemented by subclass');
  }

  /**
   * HOOK: Render data from fresh parse
   * Subclasses must implement
   * @param {Object} parseResult - Parse result data
   */
  async renderFromParse(parseResult) {
    throw new Error('renderFromParse() must be implemented by subclass');
  }

  /**
   * Reload button handler - FORCE full LLM parse, then check DB
   */
  async cycleNextBooking() {
    try {
      // Clear all UI content, show ONLY spinner
      this.clearPageUI();
      this.showLoadingSpinner();

      // Clear state to start fresh
      this.state.clear();

      // STEP 1: FORCE full LLM parse - skip cache/DB during parse
      log('RELOAD: Forcing full parse...');
      const parseResult = await this.fullParse();

      if (!parseResult?.success) {
        // Parse failed - render blank
        await this.renderFromState(null);
        if (parseResult?.error) {
          // severity: 'error' (red) for an AI failure the user must act on
          // (out of credits, bad key); 'warning' (yellow) for benign states
          // like no thread open.
          showToast(parseResult.error, parseResult.severity || 'warning');
        }
        this.showPageUI();
        return;
      }

      // STEP 2: Search DB with parsed client data
      const dbData = await this.searchDB(parseResult.data);

      // STEP 3: Render DB data if found, else parsed data
      if (dbData) {
        // On forced reload: enrich client fields from DB (green styling) but
        // KEEP freshly parsed booking data - don't overwrite with old DB booking
        if (parseResult.data) {
          if (!parseResult.data.Client) parseResult.data.Client = {};
          Object.assign(parseResult.data.Client, {
            name: dbData.name || parseResult.data.Client.name,
            email: dbData.email || parseResult.data.Client.email,
            phone: dbData.phone || parseResult.data.Client.phone,
            company: dbData.company || parseResult.data.Client.company,
            website: dbData.website || parseResult.data.Client.website,
            clientNotes: dbData.clientNotes || parseResult.data.Client.clientNotes,
            _fromDB: true
          });
        }
        await this.renderFromParse(parseResult);
        showToast('Client Found in Database', 'info');
      } else {
        await this.renderFromParse(parseResult);
        showToast('Page parsed successfully', 'success');
      }

      // Show UI elements
      this.showPageUI();

    } catch (error) {
      console.error('Reload error:', error);
      logError('Reload failed:', error);
      await this.renderFromState(null);
      this.showPageUI();
    } finally {
      this.hideLoadingSpinner();
    }
  }
}
