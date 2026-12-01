/**
 * Job Sathi — Google Forms + Google Sheets + Admin Email Notification Setup
 *
 * How to run (one-time setup inside your private Google Sheet):
 * 1. Open your Google Sheet:
 *    https://docs.google.com/spreadsheets/d/1pB3idlbA4_SJDcv2JVuCRDdtNLh5pJ4yzr5GvWeUaXA/edit
 * 2. Click Extensions -> Apps Script.
 * 3. Paste this entire file into Code.gs and click Save.
 * 4. (Optional) Update DEFAULT_ADMIN_EMAIL below if different from your Google account email.
 * 5. Select `setupPaymentSystem` in the toolbar dropdown and click Run.
 * 6. Approve the Google authorization prompt when asked.
 * 7. Open View -> Execution Log and copy the printed `GOOGLE_FORM_CONFIG` JSON.
 */

var DEFAULT_ADMIN_EMAIL = ''; // Leave empty to use your signed-in Google account email, or set e.g. 'admin@example.com'

function setupPaymentSystem() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var props = PropertiesService.getScriptProperties();

  var adminEmail = DEFAULT_ADMIN_EMAIL || props.getProperty('ADMIN_EMAIL') || Session.getEffectiveUser().getEmail();
  if (!adminEmail) {
    throw new Error('Could not determine admin email. Please set DEFAULT_ADMIN_EMAIL.');
  }
  props.setProperty('ADMIN_EMAIL', adminEmail);

  // 1. Create the Google Form with the 7 required fields
  var form = FormApp.create('Job Sathi — Payment Verification Submission');
  form.setDescription(
    'Submit your payment details after transferring the service fee via bKash, Nagad, or Rocket. ' +
    'All submissions are manually verified by our team.'
  );
  form.setCollectEmail(false);
  form.setAllowResponseEdits(false);
  form.setPublishingSummary(false);

  var nameItem = form.addTextItem().setTitle('Customer Name').setRequired(true);
  var phoneItem = form.addTextItem().setTitle('Phone Number').setRequired(true);

  var emailValidation = FormApp.createTextValidation()
    .requireTextIsEmail()
    .setHelpText('Please enter a valid email address.')
    .build();
  var emailItem = form.addTextItem()
    .setTitle('Email Address')
    .setRequired(true)
    .setValidation(emailValidation);

  var methodItem = form.addMultipleChoiceItem()
    .setTitle('Payment Method')
    .setChoiceValues(['bKash', 'Nagad', 'Rocket'])
    .setRequired(true);

  var trxItem = form.addTextItem().setTitle('Transaction ID').setRequired(true);
  var amountItem = form.addTextItem().setTitle('Payment Amount').setRequired(true);
  var orderItem = form.addTextItem().setTitle('Order ID').setRequired(true);

  // 2. Connect Google Form to this private Google Spreadsheet
  form.setDestination(FormApp.DestinationType.SPREADSHEET, ss.getId());
  SpreadsheetApp.flush();
  Utilities.sleep(1500);

  // 3. Configure the newly linked Form Responses sheet with Payment Status & Admin Notes
  var responseSheet = findFormResponseSheet_(ss, form.getPublishedUrl());
  if (responseSheet) {
    setupStatusAndNotesColumns_(responseSheet);
  }

  // 4. Create a single installable Form Submission trigger
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'onFormSubmit') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('onFormSubmit')
    .forSpreadsheet(ss)
    .onFormSubmit()
    .create();

  // 5. Extract exact prefill entry.<id> keys for frontend integration
  var probe = form.createResponse();
  probe.withItemResponse(nameItem.createResponse('__NAME__'));
  probe.withItemResponse(phoneItem.createResponse('__PHONE__'));
  probe.withItemResponse(emailItem.createResponse('__EMAIL__'));
  probe.withItemResponse(methodItem.createResponse('bKash'));
  probe.withItemResponse(trxItem.createResponse('__TRX__'));
  probe.withItemResponse(amountItem.createResponse('__AMOUNT__'));
  probe.withItemResponse(orderItem.createResponse('__ORDER__'));

  var prefillUrl = probe.toPrefilledUrl();
  var entryMap = extractEntryIds_(prefillUrl, {
    name: '__NAME__',
    phone: '__PHONE__',
    email: '__EMAIL__',
    method: 'bKash',
    trxId: '__TRX__',
    amount: '__AMOUNT__',
    orderId: '__ORDER__'
  });

  var publishedUrl = form.getPublishedUrl();
  var formActionUrl = publishedUrl.replace(/\/viewform(\?.*)?$/, '/formResponse');

  var config = {
    formViewUrl: publishedUrl,
    formActionUrl: formActionUrl,
    entries: entryMap
  };

  Logger.log('Admin Notification Email: ' + adminEmail);
  Logger.log('Spreadsheet URL: ' + ss.getUrl());
  Logger.log('GOOGLE_FORM_CONFIG = ' + JSON.stringify(config, null, 2));

  return config;
}

/**
 * Installable Form Submit Trigger
 * - Defaults Payment Status to "Pending" (never auto-verifies)
 * - Sends notification email ONLY to the website administrator
 * - Never sends automatic confirmation emails to customers
 */
function onFormSubmit(e) {
  if (!e || !e.range) return;

  var sheet = e.range.getSheet();
  var row = e.range.getRow();
  setupStatusAndNotesColumns_(sheet);

  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var statusCol = headers.indexOf('Payment Status') + 1;
  if (statusCol > 0) {
    sheet.getRange(row, statusCol).setValue('Pending');
  }

  var named = e.namedValues || {};
  var getField = function (key) {
    return (named[key] && named[key][0]) ? String(named[key][0]).trim() : '';
  };

  var timestamp = getField('Timestamp') || new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' });
  var customerName = getField('Customer Name');
  var phone = getField('Phone Number');
  var email = getField('Email Address');
  var method = getField('Payment Method');
  var trxId = getField('Transaction ID');
  var amount = getField('Payment Amount');
  var orderId = getField('Order ID');

  var adminEmail = PropertiesService.getScriptProperties().getProperty('ADMIN_EMAIL') || Session.getEffectiveUser().getEmail();
  if (!adminEmail) return;

  var subject = '[Job Sathi] New Payment Submission — ' + (orderId || 'Pending Review') + ' (' + amount + ')';
  var body = [
    'A new payment submission has arrived and is marked as Pending verification.',
    '',
    'Order ID: ' + orderId,
    'Customer Name: ' + customerName,
    'Phone Number: ' + phone,
    'Email Address: ' + email,
    'Payment Method: ' + method,
    'Payment Amount: ' + amount,
    'Transaction ID: ' + trxId,
    'Submitted At: ' + timestamp,
    'Payment Status: Pending',
    '',
    'Review and manually update status (Verified / Rejected) in Google Sheets:',
    SpreadsheetApp.getActiveSpreadsheet().getUrl()
  ].join('\n');

  MailApp.sendEmail({
    to: adminEmail,
    subject: subject,
    body: body
  });
}

function setupStatusAndNotesColumns_(sheet) {
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];

  var statusCol = headers.indexOf('Payment Status') + 1;
  if (statusCol === 0) {
    statusCol = sheet.getLastColumn() + 1;
    sheet.getRange(1, statusCol).setValue('Payment Status');
  }

  headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var notesCol = headers.indexOf('Admin Notes') + 1;
  if (notesCol === 0) {
    notesCol = sheet.getLastColumn() + 1;
    sheet.getRange(1, notesCol).setValue('Admin Notes');
  }

  var rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(['Pending', 'Verified', 'Rejected'], true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(2, statusCol, 999, 1).setDataValidation(rule);

  var headerRange = sheet.getRange(1, 1, 1, sheet.getLastColumn());
  headerRange.setBackground('#0b3b2e').setFontColor('#FFFFFF').setFontWeight('bold');
  sheet.setFrozenRows(1);
}

function findFormResponseSheet_(ss, publishedUrl) {
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    var formUrl = sheets[i].getFormUrl();
    if (formUrl && publishedUrl && formUrl.indexOf(publishedUrl.split('/viewform')[0]) !== -1) {
      return sheets[i];
    }
  }
  for (var j = 0; j < sheets.length; j++) {
    if (sheets[j].getName().indexOf('Form Responses') === 0) {
      return sheets[j];
    }
  }
  return null;
}

function extractEntryIds_(prefillUrl, markers) {
  var result = {};
  var query = prefillUrl.split('?')[1] || '';
  var pairs = query.split('&');
  for (var i = 0; i < pairs.length; i++) {
    var kv = pairs[i].split('=');
    if (kv.length < 2) continue;
    var key = decodeURIComponent(kv[0]);
    var val = decodeURIComponent(kv[1].replace(/\+/g, ' '));
    for (var field in markers) {
      if (markers.hasOwnProperty(field) && val === markers[field] && key.indexOf('entry.') === 0) {
        result[field] = key;
      }
    }
  }
  return result;
}
