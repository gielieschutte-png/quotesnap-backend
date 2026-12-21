// api/send-email.js - Vercel Serverless Function
// Emails a quote or invoice PDF to a client.
// Only people who are logged in to Azanco can use this. The app sends the
// user's Base44 login token, and we ask Base44 who it belongs to before sending.
import { Resend } from 'resend';
const resend = new Resend(process.env.RESEND_API_KEY);

// Azanco's app ID in Base44. This is not a secret (it is in the app's web address).
const BASE44_APP_ID = '6a165d94e2aaced6126d35e7';
const BASE44_ME_URL = `https://base44.app/api/apps/${BASE44_APP_ID}/entities/User/me`;

const EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

// Stops anyone putting their own links or HTML into the email
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Returns { user } when the login is valid, otherwise { status, message }
async function checkLogin(req) {
  const authHeader = req.headers.authorization || '';
  if (!/^Bearer \S+$/.test(authHeader)) {
    return { status: 401, message: 'Please log in to Azanco and try again.' };
  }

  try {
    const response = await fetch(BASE44_ME_URL, {
      headers: {
        Authorization: authHeader,
        'X-App-Id': BASE44_APP_ID,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(8000)
    });

    if (response.status >= 500 || response.status === 429) {
      console.error('❌ Base44 login check unavailable — Status:', response.status);
      return { status: 503, message: 'Could not check your login. Please try again in a minute.' };
    }
    if (!response.ok) {
      console.warn('⚠️ Base44 did not accept the login — Status:', response.status);
      return { status: 401, message: 'Your login has expired. Please log in again.' };
    }

    const user = await response.json();
    if (!user?.id || !user?.email) {
      console.warn('⚠️ Base44 returned no user for this login');
      return { status: 401, message: 'Your login has expired. Please log in again.' };
    }
    return { user };
  } catch (error) {
    console.error('❌ Base44 login check failed:', error.message);
    return { status: 503, message: 'Could not check your login. Please try again in a minute.' };
  }
}

export default async function handler(req, res) {
  // Handle CORS preflight
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed', message: 'Method not allowed' });
  }

  // Must be logged in to Azanco
  const login = await checkLogin(req);
  if (!login.user) {
    return res.status(login.status).json({ error: login.message, message: login.message });
  }
  const user = login.user;

  try {
    const { quote_number, client_name, client_contact, total, pdfBase64, doc_label, site_photos, business_name, currency_symbol } = req.body || {};
    const to = typeof req.body?.to === 'string' ? req.body.to.trim() : '';
    const cc = typeof req.body?.cc === 'string' ? req.body.cc.trim() : '';

    // Validate inputs
    if (!to || !quote_number || !pdfBase64) {
      const message = 'Missing required fields: to, quote_number, pdfBase64';
      return res.status(400).json({ error: message, message });
    }
    if (!EMAIL_PATTERN.test(to)) {
      const message = 'The client email address is not valid. Use one email address only.';
      return res.status(400).json({ error: message, message });
    }
    if (cc && !EMAIL_PATTERN.test(cc)) {
      const message = 'Your CC email address is not valid. Check it in Settings → My Profile.';
      return res.status(400).json({ error: message, message });
    }

    // Use doc_label to determine if this is a Quote or Invoice
    const label = doc_label === 'Invoice' ? 'Invoice' : 'Quote';
    const senderName = business_name || 'Your Service Provider';
    const currency = currency_symbol || 'R';
    const emailSubject = `${label} ${quote_number} from ${senderName}`.replace(/[\r\n]+/g, ' ');
    const emailHeading = label === 'Invoice' ? 'Your Invoice is Ready' : 'Your Quote is Ready';
    const filename = label === 'Invoice' ? `invoice-${quote_number}.pdf` : `quote-${quote_number}.pdf`;

    // Start with the PDF attachment
    const attachments = [
      {
        filename: filename,
        content: pdfBase64,
        contentType: 'application/pdf'
      }
    ];

    // Attach site photos (the app sends these as base64 JPEGs)
    if (Array.isArray(site_photos)) {
      site_photos.forEach((photo, i) => {
        if (photo && typeof photo === 'object' && typeof photo.base64 === 'string' && photo.base64) {
          attachments.push({
            filename: `site-photo-${i + 1}.jpg`,
            content: photo.base64,
            contentType: 'image/jpeg'
          });
        } else {
          console.warn(`⚠️ Photo ${i + 1} skipped — unrecognised format`);
        }
      });
    }

    const photosAttached = attachments.length - 1;

    // Build the email payload.
    // Reply-To is always the logged-in user, so client replies go to the
    // business and not to noreply@azanco.app. Both casings plus a raw header are
    // set because different Resend SDK versions use different field names.
    const emailPayload = {
      from: process.env.FROM_EMAIL || 'onboarding@resend.dev',
      to: to,
      subject: emailSubject,
      html: `
        <h2>${emailHeading}</h2>
        <p>Hi ${escapeHtml(client_contact || client_name)},</p>
        <p>Please find your ${label.toLowerCase()} <strong>${escapeHtml(quote_number)}</strong> attached.</p>
        <p><strong>Total: ${escapeHtml(currency)}${(Number(total) || 0).toFixed(2)}</strong></p>
        ${photosAttached > 0 ? `<p>Site photos (${photosAttached}) are also attached for your reference.</p>` : ''}
        <p>Please let us know if you have any questions.</p>
        <p>Best regards,<br>${escapeHtml(senderName)}</p>
      `,
      attachments: attachments,
      replyTo: user.email,
      reply_to: user.email,
      headers: { 'Reply-To': user.email }
    };

    // Add CC if the sender opted in to receive a copy
    if (cc) {
      emailPayload.cc = cc;
    }

    // Send email via Resend
    const { data, error } = await resend.emails.send(emailPayload);

    if (error) {
      console.error('❌ Resend rejected the email:', error);
      return res.status(500).json({
        success: false,
        message: 'Resend failed to send the email',
        error: error
      });
    }

    console.log(`✅ ${label} email sent — emailId: ${data?.id} — user: ${user.id} — photos attached: ${photosAttached} — cc: ${cc ? 'yes' : 'no'}`);
    return res.status(200).json({
      success: true,
      message: `${label} email sent successfully`,
      emailId: data?.id,
      photosAttached: photosAttached,
      ccSent: Boolean(cc),
      replyToSet: true
    });

  } catch (error) {
    console.error('❌ Email error:', error);
    return res.status(500).json({
      error: 'Failed to send email',
      message: 'Failed to send email',
      details: error.message
    });
  }
}
