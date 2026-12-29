const $ = id => document.getElementById(id);

function roomUrl(value) {
  const raw = value.trim();
  const address = raw.includes('://') ? raw : 'http://' + raw;
  let url;
  try { url = new URL(address); } catch { return null; }
  const numbers = url.hostname.split('.').map(Number);
  const ip = numbers.length === 4 && numbers.every(num => Number.isInteger(num) && num >= 0 && num <= 255);
  const [a, b] = numbers;
  if (!ip || numbers.join('.') !== url.hostname || !(url.hostname === '127.0.0.1' || a === 10 || a === 192 && b === 168 ||
      a === 172 && b >= 16 && b <= 31) || url.protocol !== 'http:' || url.username || url.password || url.search ||
      !url.port || !['/', '/collaboration'].includes(url.pathname) || url.origin === location.origin ||
      (url.hash && !/^#(?:host|invite)=[A-Za-z0-9_-]{32}$/.test(url.hash))) return null;
  url.pathname = '/collaboration';
  return url;
}

async function getJSON(path, init) {
  const result = await fetch(path, { signal: AbortSignal.timeout(7000), ...init });
  if (!result.ok) {
    const body = await result.json().catch(() => null);
    throw new Error(body?.error || '暂时无法连接协作服务。');
  }
  return result.json();
}

export function initCollabPortal() {
  const scanButton = $('collab-scan');
  const results = $('collab-results');
  const activeCard = $('collab-active');
  const projectSelect = $('collab-host-project');
  const localVideo = $('collab-host-local-video');
  let scanning = null, active = null, optionsGen = 0;
  let localProjects = new Set();
  const setNotice = (id, message) => { $(id).textContent = message; };
  function updateLocalVideo(reset) {
    const available = localProjects.has(projectSelect.value);
    $('collab-host-local-row').hidden = !available;
    localVideo.disabled = !available;
    if (reset || !available) localVideo.checked = false;
  }

  function scan() {
    if (scanning) return scanning;
    scanButton.disabled = true;
    setNotice('collab-search-status', '正在搜索局域网房间…');
    scanning = getJSON('/api/collab/discover').then(({ rooms }) => {
      const nodes = [];
      for (const room of rooms || []) {
        const url = roomUrl(room.url);
        if (!url) continue;
        const row = document.createElement('li');
        const label = document.createElement('span');
        const name = document.createElement('bdi');
        name.textContent = room.name;
        label.dir = 'ltr';
        label.append(url.host + ' · ', name);
        const link = document.createElement('a');
        link.className = 'btn';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.href = url.href;
        link.textContent = '进入房间';
        row.append(label, link);
        nodes.push(row);
      }
      results.replaceChildren(...nodes);
      setNotice('collab-search-status', nodes.length ? '找到 ' + nodes.length + ' 个房间。房间身份未经验证，请先向房主核对地址。' :
        '未发现房间。如管理员已开房，可输入邀请地址。');
    }).catch(err => {
      results.replaceChildren();
      setNotice('collab-search-status', err.message);
    }).finally(() => { scanButton.disabled = false; scanning = null; });
    return scanning;
  }

  async function loadRoomOptions() {
    const gen = ++optionsGen;
    const { adapters, active: room } = await getJSON('/api/collab/options');
    if (gen !== optionsGen) return;
    active = room;
    const host = room && roomUrl(room.hostUrl);
    const invite = room && roomUrl(room.inviteUrl);
    activeCard.hidden = !(host && invite);
    $('collab-host-form').hidden = !activeCard.hidden;
    if (host && invite) {
      $('collab-active-title').textContent = room.roomName + ' · ' + host.host;
      $('collab-open-active').href = host.href;
      $('collab-active-invite').value = invite.href;
      $('collab-room-visibility').textContent = room.lan
        ? (room.discoverable ? '同一局域网可搜索此房间。' : '广播端口不可用，可通过邀请地址加入。')
        : '此房间仅在本机可用。';
      return;
    }
    const network = $('collab-host-network');
    const previous = network.value;
    network.replaceChildren(new window.Option('仅本机', ''), ...adapters.map(item => new window.Option(item.name + ' · ' + item.address, item.address)));
    if (adapters.some(item => item.address === previous)) network.value = previous;
    const data = await getJSON('/api/projects');
    if (gen !== optionsGen) return;
    const projects = Array.isArray(data) ? data : data.projects || [];
    const selected = projectSelect.value;
    const ready = projects.filter(item => ['srt', 'ass', 'ssa'].includes(item.format) && typeof item.id === 'string');
    projectSelect.replaceChildren(...ready.map(item => new window.Option(item.name || item.id, item.id)));
    if (ready.some(item => item.id === selected)) projectSelect.value = selected;
    localProjects = new Set(ready.filter(item => item.videoExists).map(item => item.id));
    updateLocalVideo(projectSelect.value !== selected);
    $('collab-create').disabled = !ready.length;
    setNotice('collab-host-status', ready.length ? '' : '稿件库没有可用于开房的字幕稿件。');
  }

  scanButton.addEventListener('click', () => {
    void scan();
    void loadRoomOptions().catch(err => setNotice('collab-host-status', err.message));
  });
  projectSelect.addEventListener('change', () => updateLocalVideo(true));
  $('collab-join-form').addEventListener('submit', event => {
    event.preventDefault();
    const url = roomUrl($('collab-manual-address').value);
    if (!url) {
      setNotice('collab-join-status', '请输入有效的局域网房间地址或邀请链接。');
      return;
    }
    setNotice('collab-join-status', '');
    window.open(url.href, '_blank', 'noopener,noreferrer');
  });
  $('collab-copy-active').addEventListener('click', async () => {
    const field = $('collab-active-invite');
    try {
      await navigator.clipboard.writeText(field.value);
      setNotice('collab-host-status', '已复制邀请地址。');
    } catch { field.select(); }
  });
  $('collab-host-form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = $('collab-create');
    const projectId = projectSelect.value;
    if (button.disabled || !projectId) return;
    const shareLocalVideo = localVideo.checked && !localVideo.disabled;
    button.disabled = true;
    setNotice('collab-host-status', '正在创建协作房间…');
    try {
      const response = await fetch('/api/projects/' + encodeURIComponent(projectId) + '/subtitle', { signal: AbortSignal.timeout(7000) });
      const revision = (response.headers.get('ETag') || '').replace(/^"|"$/g, '');
      await response.body?.cancel();
      if (!response.ok || !revision) throw new Error('无法取得字幕版本，请在稿件库重新打开稿件。');
      await getJSON('/api/collab/open', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, revision, adapter: $('collab-host-network').value,
          roomName: $('collab-host-name').value, shareLocalVideo })
      });
      localVideo.checked = false;
      await loadRoomOptions();
      void scan();
      setNotice('collab-host-status', '房间已创建。');
    } catch (err) { setNotice('collab-host-status', err.message); }
    finally { if (!active) button.disabled = false; }
  });

  return async function openPortal() {
    void scan();
    try { await loadRoomOptions(); }
    catch (err) { setNotice('collab-host-status', err.message); }
  };
}
