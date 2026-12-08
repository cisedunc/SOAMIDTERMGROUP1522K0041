// API error codes -> what the user should know and do.
const MESSAGES = {
  NETWORK_ERROR: "Can't reach the server. Check your connection and try again.",
  INVALID_CREDENTIALS: 'Incorrect username or password.',
  UNAUTHENTICATED: 'Your session has ended. Please log in again.',
  INVALID_TOKEN: 'Your session has ended. Please log in again.',
  VALIDATION_ERROR: 'Some details are not valid. Check the fields and try again.',
  INVALID_MSSV: 'A student ID has 8–10 letters and digits, for example 522H0001.',
  STUDENT_NOT_FOUND: 'No student found with this student ID.',
  NO_OUTSTANDING_TUITION: 'This student has no tuition left to pay.',
  TUITION_ALREADY_PAID: 'This tuition fee has already been paid.',
  TUITION_BEING_PROCESSED: 'This tuition fee is being paid in another transaction.',
  INSUFFICIENT_BALANCE: 'Your available balance is not enough for this tuition fee.',
  OTP_INVALID: 'Incorrect OTP.',
  OTP_EXPIRED: 'The OTP has expired. Choose “Resend code” to get a new one.',
  OTP_ATTEMPTS_EXCEEDED: 'Wrong OTP entered 5 times, so the transaction was cancelled.',
  OTP_RESEND_TOO_SOON: 'Please wait a moment before requesting a new code.',
  TRANSACTION_ALREADY_PROCESSED: 'This transaction has already been processed.',
  TRANSACTION_EXPIRED: 'Not confirmed within 10 minutes. The fee and the held amount were released.',
  CANCELLED_BY_USER: 'You cancelled this transaction. The fee and the held amount were released.',
  HOLD_RELEASED: 'The reserved amount was released, so this payment can no longer go through.',
  PAYMENT_INTERRUPTED: 'The payment was interrupted before any money moved. Nothing was taken from your account.',
  RECOVERY_REFUNDED: 'The payment was interrupted and the fee could not be marked paid, so the full amount was refunded.',
  TUITION_NOT_LOCKED: 'The reservation for this tuition fee ended. Nothing was taken from your account.',
  TRANSACTION_NOT_FOUND: 'Transaction not found.',
  SERVICE_UNAVAILABLE: 'The system is busy. Please try again in a few minutes.',
  UPSTREAM_UNAVAILABLE: 'The system is busy. Please try again in a few minutes.',
  EMAIL_SEND_FAILED: "We couldn't send the OTP email. Please try again.",
};

export function messageFor(code, body) {
  if (code === 'OTP_INVALID' && body?.details?.attemptsLeft !== undefined) {
    const n = body.details.attemptsLeft;
    return `Incorrect OTP. You have ${n} ${n === 1 ? 'attempt' : 'attempts'} left.`;
  }
  return MESSAGES[code] || body?.message || 'Something went wrong. Please try again.';
}

export const STATUS_LABEL = {
  PENDING_OTP: 'Waiting for OTP',
  PROCESSING: 'Processing',
  SUCCESS: 'Successful',
  FAILED: 'Failed',
  EXPIRED: 'Expired',
  CANCELLED: 'Cancelled',
};
