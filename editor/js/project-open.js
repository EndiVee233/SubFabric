/** 稿件卡的打开去向（纯逻辑，供项目列表与回归测试共用）。
 *
 * 以前只要项目还在下载/提取，`openCard()` 就无条件跳详情页；已有字幕的稿件也这样，
 * 于是后台下载一久，点「打开」和点「更多」都只能看到同一个详情界面。
 * 现在的约定：
 *   · 已有字幕 → 即便后台还在忙，也进编辑器；「更多」仍可看进度。
 *   · 还没有字幕的初稿 → 先去详情页看进度；此时「打开」按钮本来就是禁用的。
 */

export function projectCreationActive(project) {
  const p = project || {};
  const draft = p.draft || null;
  if (p.fetching || (p.prepare && p.prepare.status === 'running')
    || (draft && draft.status === 'running')) return true;
  // 新建项目在 prepare / draft 建立前的短暂空窗期仍视为活动。
  return !p.format && !(draft && draft.status)
    && (!p.prepare || !p.prepare.status || p.prepare.status === 'none');
}

/** 返回 'editor' | 'details' | 'none'。
 *  「更多」始终单独走详情页；这里只决定卡片/「打开」的主去向。 */
export function projectOpenTarget(project) {
  const p = project || {};
  const hasSubtitle = !!p.format;
  const draft = p.draft || null;
  if (draft && !hasSubtitle) return 'none';          // 初稿还没有可编辑字幕
  if (projectCreationActive(p) && !hasSubtitle) return 'details';  // 还没字幕，先看进度
  return 'editor';
}
