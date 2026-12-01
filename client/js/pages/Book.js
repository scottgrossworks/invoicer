/**
 * Book - Page class for booking/invoice management
 * Extends DataPage for universal workflow
 */

import { DataPage } from './DataPage.js';
import { DateTimeUtils } from '../utils/DateTimeUtils.js';
import { PageUtils } from '../utils/Page_Utils.js';
import { Calculator } from '../utils/Calculator.js';
import { log, logError, logValidation, showToast } from '../logging.js';
import Client from '../db/Client.js';
import Booking from '../db/Booking.js';

export class Book extends DataPage {

  constructor(state) {
    super('book', state);
    this.clientFields = Client.getFieldNames();
    this.bookingFields = Booking.getFieldNames();

    // PDF render path
    this.PDF_RENDER_JS = 'js/render/PDF_render.js';

    // Track if client was loaded from database (persistent flag)
    this.clientFromDB = false;

    // Carousel: which client in state.Clients[] is currently displayed.
    // Independent of state.bookingOwnerIndex (who OWNS the booking).
    this.viewIndex = 0;
  }

  /**
   * Initialize book page (called once on app startup)
   * Wires the static carousel controls (prev/next/owner checkbox).
   * Note: Settings button handler is in sidebar.js:setupHeaderButtons()
   */
  async initialize() {
    const prevBtn = document.getElementById('clientPrevBtn');
    const nextBtn = document.getElementById('clientNextBtn');
    const ownerBox = document.getElementById('ownerAttachCheckbox');

    if (prevBtn) prevBtn.addEventListener('click', () => this.cycleClient(-1));
    if (nextBtn) nextBtn.addEventListener('click', () => this.cycleClient(1));

    if (ownerBox) {
      ownerBox.addEventListener('change', (e) => {
        if (e.target.checked) {
          // Transfer the one booking to the client in view. Same booking
          // object, data intact - only the owner changes.
          this.state.bookingOwnerIndex = this.viewIndex;
          this.populateBookingTable();
          const owner = this.state.Clients[this.viewIndex] || {};
          showToast(`Booking attached to ${owner.name || owner.email || 'this client'}`, 'info');
        } else {
          // Can't orphan the booking - exactly one owner at all times.
          // Transfer by checking the box on a DIFFERENT client.
          e.target.checked = true;
          showToast('One client must own the booking - check a different client to transfer it', 'info');
        }
      });
    }
  }

  /**
   * Page the carousel by delta (-1 prev / +1 next), clamped to array bounds
   */
  cycleClient(delta) {
    const count = this.state.Clients.length || 1;
    const next = this.viewIndex + delta;
    if (next < 0 || next >= count) return;
    this.viewIndex = next;
    this.populateBookingTable();
  }

  /**
   * DataPage hook: Run full parse (LLM extraction)
   */
  async fullParse() {
    // Use inherited reloadParser() with forceFullParse to skip prelim/DB (already done in DataPage.onShow)
    const result = await this.reloadParser({ forceFullParse: true });
    if (result?.failed) {
      // Propagate the real outcome (no thread open / AI failure) so DataPage
      // shows that message instead of a green "Page parsed successfully".
      return { success: false, error: result.error, severity: result.severity };
    }
    return { success: true, data: this.state.toObject() };
  }

  /**
   * DataPage hook: Render data from STATE cache
   */
  async renderFromState(stateData) {
    // Load Config data from DB
    await this.state.loadConfigFromDB();

    // Update state - adopt the full Clients array when present (carousel)
    if (stateData) {
      if (Array.isArray(stateData.Clients) && stateData.Clients.length > 0) {
        this.state.setClients(stateData.Clients.map(c => ({ ...c })));
        if (Number.isInteger(stateData.bookingOwnerIndex) &&
            stateData.bookingOwnerIndex < this.state.Clients.length) {
          this.state.bookingOwnerIndex = stateData.bookingOwnerIndex;
        }
      } else {
        Object.assign(this.state.Client, stateData.Client || {});
      }
      Object.assign(this.state.Booking, stateData.Booking || {});
    }

    // Open the carousel on the booking owner
    this.viewIndex = this.state.bookingOwnerIndex;

    // Render
    this.populateBookingTable();
  }

  /**
   * DataPage hook: Render data from database (with green styling)
   */
  async renderFromDB(dbData) {
    // Load Config data from DB
    await this.state.loadConfigFromDB();

    // Set persistent flag - client was found in database
    this.clientFromDB = true;

    // Update client from DB
    Object.assign(this.state.Client, {
      name: dbData.name || '',
      email: dbData.email || '',
      phone: dbData.phone || '',
      company: dbData.company || '',
      website: dbData.website || '',
      clientNotes: dbData.clientNotes || '',
      _fromDB: true
    });

    // If DB has a booking, merge non-null fields only
    // DB wins for values it has; cached/LLM-parsed values survive for null DB fields
    if (dbData.bookings?.length > 0) {
      Object.entries(dbData.bookings[0]).forEach(([key, value]) => {
        if (value !== null && value !== undefined) {
          this.state.Booking[key] = value;
        }
      });
      this.state.Booking._fromDB = true;
    }

    // DB hit populates the owner - show that client in the carousel
    this.viewIndex = this.state.bookingOwnerIndex;

    // Render with green styling
    this.populateBookingTable(true); // Pass fromDB flag
  }

  /**
   * DataPage hook: Render data from fresh parse
   */
  async renderFromParse(parseResult) {
    // Load Config data from DB
    await this.state.loadConfigFromDB();

    // Update state from parse
    // (multi-client array already merged into state.Clients by mergePageData)
    if (parseResult.data?.Client) {
      Object.assign(this.state.Client, parseResult.data.Client);
    }
    if (parseResult.data?.Booking) {
      Object.assign(this.state.Booking, parseResult.data.Booking);
    }

    // Fresh parse: open the carousel on the booking owner
    this.viewIndex = this.state.bookingOwnerIndex;

    // Render
    this.populateBookingTable();
  }

  /**
   * Not used - DataPage calls hooks directly
   */
  async onShowImpl() {
    // DataPage workflow doesn't use this
  }

  /**
   * Update UI from state changes
   */
  updateFromState(state) {
    this.state = state;
    this.populateBookingTable();
  }

  /**
   * Add current booking to Google Calendar
   * Uses Chrome identity API for OAuth token, similar to Gmailer.js pattern
   */
  async addToCalendar() {
    try {
      // VALIDATION: Check if we have a saved booking with required fields
      if (!this.state.Booking.id) {
        showToast('Please save the booking first before adding to calendar', 'error');
        return;
      }

      if (!this.state.Booking.startDate) {
        showToast('Booking must have a start date', 'error');
        return;
      }

      // Show loading state
      showToast('Adding to calendar...', 'info');

      // STEP 1: Get OAuth token from Chrome identity API
      const token = await new Promise((resolve, reject) => {
        chrome.identity.getAuthToken({ interactive: true }, (token) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve(token);
          }
        });
      });

      // console.log('OAuth token obtained for Calendar API');

      // STEP 2: Construct Calendar event object from Booking data
      const calendarEvent = this.buildCalendarEvent();

      // DEBUG: Log what we're sending to Google
      /*
      console.log('=== CALENDAR API REQUEST ===');
      console.log('Booking data:', {
        startDate: this.state.Booking.startDate,
        startTime: this.state.Booking.startTime,
        endDate: this.state.Booking.endDate,
        endTime: this.state.Booking.endTime
      });
      console.log('Calendar event payload:', JSON.stringify(calendarEvent, null, 2));
      */

      // STEP 3: Dedup, then POST (create) or PUT (update). Before creating a
      // new event, look for an identical one already on the calendar (same
      // title + same start) and update that instead of duplicating it.
      let existingEventId = this.state.Booking.gcalEventId;
      if (!existingEventId) {
        existingEventId = await this._findMatchingEvent(token, calendarEvent);
      }
      const url = existingEventId
        ? `https://www.googleapis.com/calendar/v3/calendars/primary/events/${existingEventId}`
        : 'https://www.googleapis.com/calendar/v3/calendars/primary/events';

      const response = await fetch(url, {
        method: existingEventId ? 'PUT' : 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(calendarEvent)
      });

      if (!response.ok) {
        const errorData = await response.json();
        console.error('=== CALENDAR API ERROR ===');
        console.error('Status:', response.status);
        console.error('Status Text:', response.statusText);
        console.error('Error details:', JSON.stringify(errorData, null, 2));
        throw new Error(`Calendar API error: ${errorData.error?.message || response.statusText}`);
      }

      const result = await response.json();

      // Store the event ID for future updates (session-only)
      this.state.Booking.gcalEventId = result.id;

      // SUCCESS
      const action = existingEventId ? 'updated' : 'added to';
      showToast(`Booking ${action} Google Calendar successfully`, 'success');
      // console.log('Calendar event saved:', result);

    } catch (error) {
      // ERROR HANDLING
      logError('Failed to add booking to calendar:', error);

      // User-friendly error messages
      if (error.message.includes('OAuth2')) {
        showToast('Calendar authorization failed. Are you logged into Chrome with a Google account?', 'error');
      } else if (error.message.includes('Calendar API')) {
        showToast('Google Calendar API error. Please try again.', 'error');
      } else {
        showToast('Failed to add booking to calendar', 'error');
      }
    }
  }

  /**
   * Find the existing calendar event for this booking: same date + start time +
   * location = the same gig. The TITLE is intentionally ignored, so a misspelled
   * or edited title (or added info) updates the existing event rather than
   * creating a duplicate. No DB needed - it reads the live calendar.
   * @returns {Promise<string|null>} matching event id, or null
   */
  async _findMatchingEvent(token, ev) {
    const start = ev.start?.dateTime || ev.start?.date;
    if (!start) return null; // need at least a date to match on
    const day = String(start).slice(0, 10); // YYYY-MM-DD (local day)
    const dayStart = new Date(day + 'T00:00:00');
    const params = new URLSearchParams({
      timeMin: dayStart.toISOString(),
      timeMax: new Date(dayStart.getTime() + 86400000).toISOString(),
      singleEvents: 'true'
    });
    // A timed event compares by instant; an all-day event by its date.
    const startKey = (dt) => !dt ? '' : (dt.length === 10 ? dt : String(new Date(dt).getTime()));
    const norm = (s) => (s || '').trim().toLowerCase();
    const targetStart = startKey(start);
    const targetLoc = norm(ev.location);
    try {
      // List the day's events and match locally. (Google's `q` full-text search
      // can miss events, which is what let duplicates slip through.)
      const res = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`,
        { headers: { 'Authorization': `Bearer ${token}` } }
      );
      if (!res.ok) return null;
      const data = await res.json();
      const hit = (data.items || []).find(it =>
        startKey(it.start?.dateTime || it.start?.date) === targetStart &&
        norm(it.location) === targetLoc
      );
      return hit ? hit.id : null;
    } catch (e) {
      logError('Calendar dedup lookup failed:', e.message);
      return null; // never block the create on a lookup failure
    }
  }

  /**
   * Build Google Calendar event object from current Booking state
   * @returns {Object} Calendar API event object
   */
  buildCalendarEvent() {
    const booking = this.state.Booking;
    const client = this.state.Client;

    // Build event object following Google Calendar API v3 format
    const event = {
      summary: booking.title || 'Booking',
      description: this.buildEventDescription(),
      location: booking.location || undefined
    };

    // Handle date/time combinations
    // CASE 1: Full datetime (startDate + startTime + endDate + endTime)
    if (booking.startDate && booking.startTime && booking.endDate && booking.endTime) {
      // CONVERT 12-hour to 24-hour format before combining
      // Database stores times like "2:00pm", Calendar API needs "14:00"
      const startTime24 = DateTimeUtils.convertTo24Hour(booking.startTime);
      const endTime24 = DateTimeUtils.convertTo24Hour(booking.endTime);

      event.start = {
        dateTime: this.combineDateAndTime(booking.startDate, startTime24),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
      };
      event.end = {
        dateTime: this.combineDateAndTime(booking.endDate, endTime24),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
      };
    }
    // CASE 2: All-day event (startDate only, or startDate + endDate without times)
    else if (booking.startDate) {
      event.start = {
        date: this.extractDateOnly(booking.startDate)
      };
      event.end = {
        date: booking.endDate ? this.extractDateOnly(booking.endDate) : this.extractDateOnly(booking.startDate)
      };
    }
    // CASE 3: No date (shouldn't happen due to validation, but handle gracefully)
    else {
      throw new Error('Booking must have at least a start date');
    }

    // Add client as attendee if email exists
    if (client.email) {
      event.attendees = [{ email: client.email }];
    }

    return event;
  }

  /**
   * Build event description from booking and client data
   * @returns {string} Formatted description
   */
  buildEventDescription() {
    const booking = this.state.Booking;
    const client = this.state.Client;
    const parts = [];

    // Client info
    if (client.name) {
      parts.push(`Client: ${client.name}`);
    }
    if (client.company) {
      parts.push(`Company: ${client.company}`);
    }
    if (client.email) {
      parts.push(`Email: ${client.email}`);
    }
    if (client.phone) {
      parts.push(`Phone: ${client.phone}`);
    }

    // Booking details
    if (booking.description) {
      parts.push(`\nDescription: ${booking.description}`);
    }
    if (booking.duration) {
      parts.push(`Duration: ${booking.duration} hours`);
    }
    if (booking.hourlyRate) {
      parts.push(`Rate: $${booking.hourlyRate}/hour`);
    }
    if (booking.flatRate) {
      parts.push(`Flat Rate: $${booking.flatRate}`);
    }
    if (booking.totalAmount) {
      parts.push(`Total: $${booking.totalAmount}`);
    }
    if (booking.notes) {
      parts.push(`\nNotes: ${booking.notes}`);
    }

    return parts.join('\n');
  }

  /**
   * Combine ISO date and a time ("14:30", "1:00", or a bare hour "1") into RFC3339.
   * A bare hour 1-11 is read as PM - gigs are afternoon/evening, not AM.
   */
  combineDateAndTime(isoDate, time24) {
    const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(String(time24 ?? '').trim());
    if (!m) {
      console.error('Invalid time format:', time24);
      throw new Error(`Invalid time format: "${time24}". Expected like "1:00 PM" or "14:30"`);
    }
    let hour = parseInt(m[1], 10);
    if (!m[2] && hour >= 1 && hour <= 11) hour += 12; // bare hour -> PM
    time24 = `${String(hour).padStart(2, '0')}:${m[2] || '00'}`;

    const dateOnly = this.extractDateOnly(isoDate);

    // Build datetime and get timezone offset
    const date = new Date(`${dateOnly}T${time24}:00`);

    // Validate the date is valid
    if (isNaN(date.getTime())) {
      console.error('Invalid date created from:', { dateOnly, time24 });
      throw new Error(`Invalid datetime: ${dateOnly}T${time24}:00`);
    }

    const offset = -date.getTimezoneOffset();
    const offsetHours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
    const offsetMins = String(Math.abs(offset) % 60).padStart(2, '0');
    const offsetSign = offset >= 0 ? '+' : '-';

    // Return RFC3339 format: "2025-11-15T14:30:00-08:00"
    return `${dateOnly}T${time24}:00${offsetSign}${offsetHours}:${offsetMins}`;
  }

  /**
   * Extract date portion from ISO datetime string
   * @param {string} isoDate - ISO date string
   * @returns {string} Date in YYYY-MM-DD format
   */
  extractDateOnly(isoDate) {
    // Handle both "2025-11-15T00:00:00.000Z" and "2025-11-15" formats
    return isoDate.split('T')[0];
  }

  /**
   * Get action buttons for book page
   */
  getActionButtons() {
    return [
      { id: 'cancelBtn', label: 'Calendar', handler: () => this.addToCalendar() },
      { id: 'saveBtn', label: 'Save', handler: () => this.onSave() },
      { id: 'pdfBtn', label: 'PDF', handler: () => this.onPdf() }
    ];
  }

  /**
   * Populate the page: client carousel section + booking section.
   * CLIENT section (tinted) shows Clients[viewIndex] with prev/next paging.
   * BOOKING section is live/editable only when the viewed client OWNS the
   * booking (viewIndex === bookingOwnerIndex); for non-owners it renders
   * blank, greyed, read-only - the booking data is intact, just not theirs.
   * Applies green styling (honeydew + LEEDZ_GREEN border) if client loaded from DB.
   */
  populateBookingTable() {
    const tbody = document.getElementById('booking_tbody');
    const table = document.getElementById('booking_table');
    if (!tbody || !table) return;

    // Clamp carousel view to the clients array
    if (this.state.Clients.length === 0) this.state.Clients.push({});
    if (this.viewIndex >= this.state.Clients.length) this.viewIndex = 0;

    // Deduce missing names (email local-part last resort) so no blank names
    this.state.applyNameFallbacks();

    const isOwnerView = (this.viewIndex === this.state.bookingOwnerIndex);
    const client = this.state.Clients[this.viewIndex];

    // AUTO-FILL: endDate always matches startDate when endDate is empty
    if (this.state.Booking.startDate && !this.state.Booking.endDate) {
      this.state.Booking.endDate = this.state.Booking.startDate;
    }

    // AUTO-CALC: duration from startTime + endTime when duration is empty
    if (this.state.Booking.startTime && this.state.Booking.endTime && !this.state.Booking.duration) {
      const duration = DateTimeUtils.calculateDuration(this.state.Booking.startTime, this.state.Booking.endTime);
      if (duration !== null) {
        this.state.Booking.duration = duration;
      }
    }

    // AUTO-CALC: totalAmount from hourlyRate * duration (or flatRate)
    if (this.state.Booking.duration && !this.state.Booking.totalAmount) {
      const total = Calculator.calculateTotal(this.state.Booking);
      if (total !== null) {
        this.state.Booking.totalAmount = total;
      }
    }

    // ---- CLIENT SECTION (carousel) ----
    this.renderClientSection(client, isOwnerView);

    // ---- BOOKING SECTION ----
    tbody.innerHTML = '';

    // Non-owner view: greyed shell (CSS .non-owner)
    table.classList.toggle('non-owner', !isOwnerView);

    // Green styling only on the live (owner) table when client came from DB
    if (isOwnerView && (this.clientFromDB || this.state.Client._fromDB)) {
      table.classList.add('thankyou-table-from-db');  // Reuse same CSS class
    } else {
      table.classList.remove('thankyou-table-from-db');
    }

    // Rate fields are rendered by Calculator (owner view only)
    const rateFields = ['duration', 'hourlyRate', 'flatRate', 'totalAmount'];
    const skipFields = ['id', 'clientId', 'createdAt', 'updatedAt', ...rateFields];

    // Booking fields only - client fields live in the carousel section above
    this.bookingFields.forEach(field => {
      if (skipFields.includes(field)) return;

      const row = document.createElement('tr');

      // Field name cell
      const nameCell = document.createElement('td');
      nameCell.className = 'field-name';
      nameCell.textContent = (field === 'startDate') ? 'date' : field;

      // Field value cell with input
      const valueCell = document.createElement('td');
      valueCell.className = 'field-value';

      const input = document.createElement('input');
      input.type = 'text';
      input.setAttribute('data-field', field);

      if (!isOwnerView) {
        // Blank + read-only: this client does not own the booking
        input.value = '';
        input.disabled = true;
      } else {
        // Convert to display formats
        let displayValue = this.state.Booking[field] || '';

        // DATES
        if ((field === 'startTime' || field === 'endTime') && displayValue) {
          displayValue = DateTimeUtils.convertTo12Hour(displayValue);
        }
        if ((field === 'startDate' || field === 'endDate') && displayValue) {
          displayValue = DateTimeUtils.formatDateForDisplay(displayValue);
        }

        input.value = displayValue;

        // Add event listener to sync changes back to state on input
        input.addEventListener('input', (event) => {
          this.syncFormFieldToState(field, event.target.value);
        });

        // Add Enter key listener to commit and format the value
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            this.commitAndFormatField(field, event.target);
          }
        });

        // Add blur listener to commit and format when user leaves field
        input.addEventListener('blur', (event) => {
          this.commitAndFormatField(field, event.target);
        });
      }

      valueCell.appendChild(input);
      row.appendChild(nameCell);
      row.appendChild(valueCell);
      tbody.appendChild(row);
    });

    if (isOwnerView) {
      // Render rate fields using Calculator (includes duration for Book)
      Calculator.renderFields(
        tbody,
        this.state.Booking,
        () => this.updateFromState(this.state),
        { includeDuration: true }
      );
    } else {
      // Blank read-only rate rows to keep the table shape recognizable
      rateFields.forEach(field => {
        const row = document.createElement('tr');
        const nameCell = document.createElement('td');
        nameCell.className = 'field-name';
        nameCell.textContent = field;
        const valueCell = document.createElement('td');
        valueCell.className = 'field-value';
        const input = document.createElement('input');
        input.type = 'text';
        input.disabled = true;
        valueCell.appendChild(input);
        row.appendChild(nameCell);
        row.appendChild(valueCell);
        tbody.appendChild(row);
      });
    }
  }

  /**
   * Render the client carousel: "Client N of M" nav, owner checkbox, and
   * the tinted client table for the client currently in view. Edits write
   * straight into state.Clients[viewIndex] (via syncFormFieldToState).
   */
  renderClientSection(client, isOwnerView) {
    const count = this.state.Clients.length;

    const label = document.getElementById('clientCarouselLabel');
    if (label) label.textContent = `Client ${this.viewIndex + 1} of ${count}`;

    const prevBtn = document.getElementById('clientPrevBtn');
    const nextBtn = document.getElementById('clientNextBtn');
    if (prevBtn) prevBtn.disabled = (this.viewIndex === 0);
    if (nextBtn) nextBtn.disabled = (this.viewIndex >= count - 1);

    // Checkbox reflects ownership of the client IN VIEW
    const ownerBox = document.getElementById('ownerAttachCheckbox');
    if (ownerBox) ownerBox.checked = isOwnerView;

    const ctable = document.getElementById('client_table_book');
    const ctbody = document.getElementById('client_tbody_book');
    if (!ctable || !ctbody) return;

    // Green when THIS client came from the DB
    if (client._fromDB || (isOwnerView && this.clientFromDB)) {
      ctable.classList.add('thankyou-table-from-db');
    } else {
      ctable.classList.remove('thankyou-table-from-db');
    }

    ctbody.innerHTML = '';
    const skipFields = ['id', 'createdAt', 'updatedAt'];

    this.clientFields.forEach(field => {
      if (skipFields.includes(field)) return;

      const row = document.createElement('tr');

      const nameCell = document.createElement('td');
      nameCell.className = 'field-name';
      nameCell.textContent = field;

      const valueCell = document.createElement('td');
      valueCell.className = 'field-value';

      const input = document.createElement('input');
      input.type = 'text';
      input.setAttribute('data-field', field);

      let displayValue = client[field] || '';
      if (field === 'phone') {
        displayValue = Book.formatPhoneForDisplay(displayValue);
      }
      input.value = displayValue;

      input.addEventListener('input', (event) => {
        this.syncFormFieldToState(field, event.target.value);
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          this.commitAndFormatField(field, event.target);
        }
      });
      input.addEventListener('blur', (event) => {
        this.commitAndFormatField(field, event.target);
      });

      valueCell.appendChild(input);
      row.appendChild(nameCell);
      row.appendChild(valueCell);
      ctbody.appendChild(row);
    });
  }

  /**
   * Commit and format field value when user presses Enter or leaves field
   * @param {string} fieldName - The field being committed
   * @param {HTMLInputElement} inputElement - The input element
   */
  commitAndFormatField(fieldName, inputElement) {
    const rawValue = inputElement.value.trim();

    // Sync to state first
    this.syncFormFieldToState(fieldName, rawValue);

    // Auto-calculate duration if time fields are committed
    if (['startTime', 'endTime'].includes(fieldName)) {
      this.calculateDuration();
    }

    // Format and update display based on field type
    let formattedValue = rawValue;

    // Format time fields to 12-hour format
    if (['startTime', 'endTime'].includes(fieldName) && rawValue) {
      const timeValue = DateTimeUtils.toGig24Hour(rawValue);
      if (timeValue) {
        formattedValue = DateTimeUtils.convertTo12Hour(timeValue);
      }
    }

    // Format date fields
    // NOTE: endDate is hidden from the UI and never edited by the user.
    // All gigs are 1-day events — endDate is always auto-set to match startDate.
    if (fieldName === 'startDate' && rawValue) {
      const isoDate = DateTimeUtils.parseDisplayDateToISO(rawValue);
      if (!isNaN(new Date(isoDate).getTime())) {
        formattedValue = DateTimeUtils.formatDateForDisplay(isoDate);
        PageUtils.autoCompleteEndDate(isoDate, this.state, '[data-field="endDate"]');
      } else {
        this.state.Booking.startDate = null;
        inputElement.value = '';
        showToast('Invalid date', 'error');
        return;
      }
    }

    // Format phone fields
    if (fieldName === 'phone' && rawValue) {
      formattedValue = Book.formatPhoneForDisplay(rawValue);
    }

    // Update the input display and exit edit mode
    inputElement.value = formattedValue;
    inputElement.blur();
  }

  /**
   * Sync form field to state with format conversions
   * @param {string} fieldName - Field name
   * @param {string} displayValue - Value from UI (display format)
   */
  syncFormFieldToState(fieldName, displayValue) {
    // Convert display formats back to canonical formats
    let canonicalValue = displayValue;

    // Handle date fields - convert from display format to ISO format
    if ((fieldName === 'startDate' || fieldName === 'endDate') && displayValue) {
      canonicalValue = DateTimeUtils.parseDisplayDateToISO(displayValue);

    // Handle time fields - convert from 12-hour to 24-hour format
    } else if ((fieldName === 'startTime' || fieldName === 'endTime') && displayValue) {
      canonicalValue = DateTimeUtils.toGig24Hour(displayValue); // "1:30" -> 1:30 PM

    // Handle duration fields - remove 'hours' suffix for storage
    } else if (fieldName === 'duration' && displayValue) {
      canonicalValue = displayValue.replace(/\s*hours\s*/i, '').trim();

    // Handle currency fields - remove $ and convert to number
    } else if (['hourlyRate', 'flatRate', 'totalAmount'].includes(fieldName) && displayValue) {
      canonicalValue = parseFloat(displayValue.toString().replace(/[$,]/g, '')) || 0;

    // Handle phone fields - remove formatting for storage
    } else if (fieldName === 'phone' && displayValue) {
      canonicalValue = displayValue.replace(/[^\d]/g, '');
    }

    if (this.clientFields.includes(fieldName)) {
      // Client edits apply to the client IN VIEW (carousel), who may or may
      // not be the booking owner - never blindly to state.Client (the owner)
      this.state.Clients[this.viewIndex][fieldName] = canonicalValue;
    } else if (this.bookingFields.includes(fieldName)) {
      this.state.Booking[fieldName] = canonicalValue;
    }
  }

  /**
   * Calculate duration from start/end times
   * State handles calculation, page handles UI updates
   */
  calculateDuration() {
    // State calculates and updates its own duration
    const calculated = this.state.calculateDuration();

    if (calculated) {
      // Compute the total directly (no conditional callback): the old
      // calculateAndUpdateTotal path only refreshed the UI when a rate was
      // already entered, so times-first entry computed the duration into state
      // but NEVER displayed it — the "calculator disconnected" bug (2026-07-22).
      const total = Calculator.calculateTotal(this.state.Booking);
      if (total !== null) {
        this.state.Booking.totalAmount = total;
      }
      // ALWAYS refresh so the duration cell appears immediately, rate or no rate.
      this.updateFromState(this.state);
    }
  }

  /**
   * Open PDF settings page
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
    }
  }

  /**
   * Save the current state via the configured DB layer
   */
  async onSave() {
    try {
      // Never block a save on a missing name - deduce from email local-part
      this.state.applyNameFallbacks();

      // Ensure current state is saved to Chrome storage for PDF settings page
      // (saves ALL clients in the array + the one booking, attached to owner)
      await this.state.save();

      // Show toast on success/failure
      if (this.state.status === 'saved') {
        // Set _fromDB flag after successful save to trigger green styling
        this.state.Client._fromDB = true;

        // Refresh UI to show green "from DB" styling and updated IDs
        this.updateFromState(this.state);

        showToast('Data saved successfully', 'success');
      } else {
        showToast('Database server is not available. You can still generate and preview invoices.', 'error');
      }

    } catch (e) {
      // Check if this is a validation error (user input error, not program error)
      if (e.message && e.message.includes('validation failed')) {
        logValidation('Save blocked by validation:', e.message);

        // Extract the specific validation errors from the message
        const errorMatch = e.message.match(/validation failed:\s*(.+)/i);
        const errorDetails = errorMatch ? errorMatch[1] : e.message;

        showToast(errorDetails, 'error');
        console.warn('Validation details:', e);
      } else {
        // Program error - use logError
        logError('Save failed:', e);
        showToast('Save failed. You can still generate and preview invoices.', 'error');
        console.warn('Error details:', e);
      }
    }
  }

  /**
   * Render PDF invoice
   */
  async onPdf() {
    try {
      log('Updating state...');
      await this.state.load(); // Reload state from storage to ensure latest settings

      log('Rendering PDF...');

      // Import PDF render class directly
      const { default: PDF_render } = await import(chrome.runtime.getURL(this.PDF_RENDER_JS));
      const pdfRender = new PDF_render();
      await pdfRender.render(this.state);

      log('PDF generated successfully!');
    } catch (e) {
      logError('PDF render failed:', e);
      log('PDF render failed');
      showToast('PDF Render failed', 'error');
    }
  }

  // ============================================================================
  // STATIC FORMATTING UTILITIES
  // ============================================================================

  /**
   * Format currency value for display
   * @param {number|string} value - Numeric value
   * @returns {string} Formatted currency (e.g., "$150.00")
   */
  static formatCurrency(value) {
    if (value === null || value === undefined || value === '') {
      return '$0.00';
    }

    const numericValue = parseFloat(String(value).replace(/[$,]/g, ''));
    if (isNaN(numericValue)) {
      return '$0.00';
    }

    return `$${numericValue.toFixed(2)}`;
  }

  /**
   * Format duration for display
   * @param {number|string} value - Duration value
   * @returns {string} Formatted duration (e.g., "4 hours")
   */
  static formatDuration(value) {
    if (value === null || value === undefined || value === '') {
      return '0 hours';
    }

    const strValue = String(value).trim();

    // If already has 'hours', return as is
    if (strValue.includes('hours')) {
      return strValue;
    }

    // Add 'hours' suffix to any non-empty value
    return `${strValue} hours`;
  }

  /**
   * Format phone number for display (US format)
   * @param {string} value - Phone number
   * @returns {string} Formatted phone (e.g., "555-123-4567")
   */
  static formatPhoneForDisplay(value) {
    if (!value) return value;

    // Remove any existing formatting
    const digitsOnly = value.toString().replace(/[^\d]/g, '');

    // Handle 10-digit US numbers
    if (digitsOnly.length === 10) {
      return `${digitsOnly.slice(0, 3)}-${digitsOnly.slice(3, 6)}-${digitsOnly.slice(6)}`;
    }

    // Handle 11-digit with country code (remove leading 1)
    if (digitsOnly.length === 11 && digitsOnly.startsWith('1')) {
      const phone = digitsOnly.slice(1);
      return `${phone.slice(0, 3)}-${phone.slice(3, 6)}-${phone.slice(6)}`;
    }

    // Return as-is for other formats
    return value;
  }
}
