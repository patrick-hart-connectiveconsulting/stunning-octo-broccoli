// The "Suggest an event" form. It posts to this website's own server, which holds the API key.
const form = document.getElementById('suggest-form');
const note = form.querySelector('.form-note');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = form.querySelector('button');
  const data = Object.fromEntries(new FormData(form));
  data.start = new Date(data.start).toISOString(); // the visitor's time zone
  button.disabled = true;
  try {
    const res = await fetch('/suggest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error?.message || 'The suggestion was not sent');
    form.reset();
    note.className = 'form-note';
    note.textContent = 'Thank you. Your suggestion is waiting as a draft in the admin pages, under Demo events.';
  } catch (err) {
    note.className = 'form-note bad';
    note.textContent = `${err.message}. Check the form and try again.`;
  } finally {
    button.disabled = false;
  }
});
