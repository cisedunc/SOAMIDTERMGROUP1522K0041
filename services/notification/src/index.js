/**
 * notification-service
 * Owns: sending email through the external SMTP server (Mailpit in Docker, or Gmail).
 * No database.
 *
 * Internal (Docker network): POST /internal/notifications/email { to, subject, text, html? }
 *
 * MAIL_MODE=log prints emails to the console instead of sending (handy without SMTP).
 */
const nodemailer = require('nodemailer');
const { z } = require('zod');
const { createApp, start } = require('../../../shared/app');
const { validate, AppError } = require('../../../shared/errors');
const { log } = require('../../../shared/logger');

const SERVICE = 'notification-service';
const PORT = Number(process.env.PORT || 3004);
const MAIL_MODE = process.env.MAIL_MODE || 'smtp';
const MAIL_FROM = process.env.MAIL_FROM || 'iBanking TDTU <no-reply@ibanking.local>';

const transporter =
  MAIL_MODE === 'log'
    ? nodemailer.createTransport({ jsonTransport: true })
    : nodemailer.createTransport({
        host: process.env.SMTP_HOST || 'localhost',
        port: Number(process.env.SMTP_PORT || 1025),
        secure: process.env.SMTP_SECURE === 'true', // true for port 465
        auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
      });

const app = createApp(SERVICE);

const emailSchema = z.object({
  to: z.email('to must be a valid email'),
  subject: z.string().min(1).max(200),
  text: z.string().min(1),
  html: z.string().optional(),
});

app.post('/internal/notifications/email', async (req, res) => {
  const mail = validate(emailSchema, req.body);
  try {
    const info = await transporter.sendMail({ from: MAIL_FROM, ...mail });
    log(SERVICE, 'info', 'email sent', {
      requestId: req.id,
      to: mail.to,
      subject: mail.subject,
      ...(MAIL_MODE === 'log' ? { text: mail.text } : {}),
    });
    res.status(202).json({ accepted: true, messageId: info.messageId });
  } catch (err) {
    log(SERVICE, 'error', 'email failed', { requestId: req.id, to: mail.to, error: err.message });
    throw new AppError(502, 'EMAIL_SEND_FAILED', 'Could not send email');
  }
});

start(app, SERVICE, PORT);
