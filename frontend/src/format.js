const money = new Intl.NumberFormat('en-US');

export const vnd = (n) => (n === null || n === undefined ? '—' : `${money.format(n)} VND`);

// "04 Nov 2026, 15:54": day-month-year with a month name, so it can't be misread
export const dateTime = (iso) =>
  iso
    ? new Date(iso).toLocaleString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—';

export const dateOnly = (d) => d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

export const shortId = (id) => id?.slice(0, 8).toUpperCase();
