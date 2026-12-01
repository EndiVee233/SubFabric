import assert from 'node:assert/strict';

// Exercise enabled motion separately from the still-frame color and layout audit.
export async function checkWorkspaceMotion(browser, projectId = 'p-theme-audit') {
  const prefsKey = 'subfabric-studio-v1';
  const original = await browser.eval(`localStorage.getItem('${prefsKey}')`);
  const applyPrefs = value => browser.eval(`(() => {
    const key = '${prefsKey}', next = ${JSON.stringify(value)};
    localStorage.setItem(key, next);
    window.dispatchEvent(new StorageEvent('storage', {key, newValue:next}));
  })()`);
  const go = async (hash, view) => {
    await browser.eval(`location.hash = ${JSON.stringify(hash)}`);
    await browser.waitFor(`!document.getElementById(${JSON.stringify(view)}).hidden`);
    await browser.eval('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  };
  const pageMotion = selector => browser.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)}), style = getComputedStyle(el);
    return {name:style.animationName, delay:style.animationDelay, design:document.body.dataset.design,
      motion:document.body.dataset.motion, classes:el.className, page:el.closest('.workspace-page,#home-view')?.className,
      uwp:el.hasAttribute('data-uwp-enter'), material:el.hasAttribute('data-my-enter')};
  })()`);
  const exportMotion = async (enabled) => {
    await go('#/project/' + projectId, 'app');
    await browser.waitFor(`window.__dbg.state.project?.id === ${JSON.stringify(projectId)} && !document.getElementById('btn-export-video').disabled`);
    // The isolated subtitle-only project offers to relink its missing source media.
    await browser.eval(`if (!document.getElementById('confirm-overlay').hidden) document.getElementById('confirm-no').click();
      window.__panel.showTab('settings', {instant:true})`);
    const result = await browser.eval(`(async () => {
      const open = () => document.getElementById('btn-export-video').click();
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      open();
      await frame();
      const el = document.getElementById('sf-export-video'), panel = el.querySelector('.sf-ev-panel');
      const entering = panel.getAnimations().some(a => a.transitionProperty === 'transform');
      await Promise.all([...el.getAnimations(), ...panel.getAnimations()].map(a => a.finished));
      document.getElementById('sf-ev-close').click();
      const exiting = {inert:el.inert, hidden:el.hidden, display:getComputedStyle(el).display};
      open();
      await frame();
      const reopened = !el.inert && !el.hidden;
      document.getElementById('sf-ev-close').click();
      await Promise.all([...el.getAnimations(), ...panel.getAnimations()].map(a => a.finished));
      return {entering, exiting, reopened, closed:getComputedStyle(el).display === 'none'};
    })()`);
    assert.equal(result.entering, enabled, 'export panel uses the effective motion preference');
    assert.deepEqual(result.exiting, {inert:true, hidden:true, display:enabled ? 'flex' : 'none'});
    assert.ok(result.reopened && result.closed, 'a rapid reopen survives the previous exit');
  };
  try {
    for (const [themePack, cardAnimation] of [['windows-uwp','uwp-enter-item'], ['material-you','sf-home-card-in']]) {
      await applyPrefs(JSON.stringify({...JSON.parse(original), themePack, motion:'on'}));
      await go('#/batch', 'batch-view');
      await go('#/home', 'home-view');
      const library = await pageMotion('#home-view .proj-card');
      await go('#/collaboration', 'collab-view');
      const cards = await Promise.all([1, 2].map(i => pageMotion('.collab-workspace-card:nth-child(' + i + ')')));
      assert.equal(library.name, cardAnimation, themePack + ' library cards ' + JSON.stringify(library));
      assert.ok(cards.every(card => card.name === library.name) && cards[0].delay !== cards[1].delay,
        themePack + ' collaboration uses the same staggered entry as the library');
      await exportMotion(true);
    }
    await applyPrefs(JSON.stringify({...JSON.parse(original),themePack:'windows-uwp',motion:'on'}));
    await go('#/batch', 'batch-view');
    assert.equal((await pageMotion('.batch-queue-card')).name, 'uwp-enter-item');
    await go('#/collaboration', 'collab-view');
    await browser.eval('document.querySelector(\'#sf-nav a[data-route="dashboard"]\').click()');
    assert.equal((await pageMotion('#collab-view')).name, 'uwp-page-out');
    await go('#/home', 'home-view');
    await browser.eval('new Promise(resolve => setTimeout(resolve, 230))');
    assert.equal(await browser.eval('location.hash'), '#/home', 'latest navigation wins during exit');
    for (const system of [false, true]) {
      await browser.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:system ? 'reduce' : 'no-preference'}]});
      await applyPrefs(JSON.stringify({...JSON.parse(original),themePack:'windows-uwp',motion:system ? 'on' : 'off'}));
      await go('#/collaboration', 'collab-view');
      assert.equal((await pageMotion('.collab-workspace-card')).name, 'none');
      await exportMotion(false);
      await go('#/home', 'home-view');
    }
  } finally {
    await browser.send('Emulation.setEmulatedMedia',{features:[]});
    await applyPrefs(original);
  }
}
