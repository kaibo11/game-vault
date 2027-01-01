const $ = id => document.getElementById(id);
const icons = {
  resume: 'M6 4l13 8-13 8Z',
  switch: 'M3 7h17l-4-4m5 14H4l4 4',
  library: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  stop: 'M5 5h14v14H5z',
  back: 'M20 12H4m7-7-7 7 7 7'
};
let current, games, switching = false, busy = false;
// The selected row remains authoritative if Windows moves keyboard focus.
let selected = null;
function select(btn) {
  if (!btn) return;
  selected?.classList.remove('selected');
  selected = btn;
  btn.classList.add('selected');
  if (btn !== document.activeElement) btn.focus({ preventScroll: true });
  btn.scrollIntoView({ block: 'nearest' });
}

function updateTime() {
  if (!current) return;
  const seconds = Math.max(0, Math.floor((Date.now() - current.startedAt) / 1000));
  $('time').textContent = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}
setInterval(updateTime, 1000);

async function act(action, pid = current.pid) {
  if (busy) return;
  busy = true;
  try {
    if (!await window.play.action(action, pid)) {
      $('error').textContent = action === 'stop' ? '关闭失败，请检查游戏权限。' : '无法切换到游戏窗口，可按 Alt + Tab 切换。';
    }
  } catch {
    $('error').textContent = '操作失败，请重试。';
  } finally {
    busy = false;
  }
}

function addButton(icon, text, click) {
  const btn = document.createElement('button');
  btn.className = icon;
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="' + icons[icon] + '"/></svg><span></span>';
  btn.lastChild.textContent = text;
  btn.onclick = click;
  btn.onfocus = () => { if (btn !== selected) select(btn); };
  btn.onpointermove = e => { if (e.movementX || e.movementY) select(btn); };
  $('actions').append(btn);
}

function draw(list = false) {
  switching = list;
  $('actions').replaceChildren();
  $('error').textContent = '';
  $('back').textContent = list ? '返回' : '继续游戏';
  $('title').textContent = list ? '切换游戏实例' : current.title;
  $('name').textContent = current.name;
  updateTime();
  if (list) {
    for (const g of games) {
      addButton('resume', g.title + ' · ' + g.name + '  #' + g.pid, () => act('resume', g.pid));
    }
    addButton('back', '返回', () => draw());
  } else {
    addButton('resume', '继续游戏', () => act('resume'));
    if (games.length > 1) addButton('switch', '切换游戏实例（' + games.length + '）', () => draw(true));
    addButton('library', '返回海报墙', () => act('library'));
    addButton('stop', '关闭当前实例', () => act('stop'));
  }
  select($('actions').firstElementChild);
}

window.play.listen(data => {
  games = data.games;
  current = games.find(g => g.pid === data.active);
  draw();
});

function navigate(key) {
  if (!current || busy) return;
  const buttons = [...$('actions').children];
  const index = Math.max(0, buttons.indexOf(selected));
  if (key === 'Escape') return switching ? draw() : act('dismiss');
  if (key === 'Enter') return buttons[index]?.click();
  const delta = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;
  select(buttons[Math.max(0, Math.min(buttons.length - 1, index + delta))]);
}

window.addEventListener('keydown', e => {
  if (!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Escape','Enter'].includes(e.key)) return;
  e.preventDefault();
  if (!e.repeat || e.key.startsWith('Arrow')) navigate(e.key);
});
document.body.addEventListener('click', e => { if (e.target === document.body) navigate('Escape'); });
window.play.navigate(navigate);
