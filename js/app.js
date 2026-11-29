// 应用入口：hash 路由（#/today #/library #/study/:id #/dictation/:episodeId[单句练习] #/training/:id/:step[五步训练] #/reading[/:episodeId][精读练习] #/review #/vocab[生词本] #/recite[背词] #/stats #/teacher[教师学情] #/manage），
// 导航高亮，切页前执行上一页的清理（暂停音频、停定时器）。

import { initUiControls } from './global-ui.js';
import { initCheckinReporter } from './checkin-reporter.js';
import { runDestroy, lastEpisode } from './state.js';
import { esc } from './util.js';
import { getCachedToken } from './class-cloud.js';

// 视图模块全部路由级动态 import：首屏只拉当前路由所需（含传递依赖），
// 11MB 词典数据经 dict.js 的后台预热进入，不再挂在首屏静态模块图上。
const routes = [
  { re: /^#\/today$/, nav: 'today', view: () => import('./views/today.js') },
  { re: /^#\/student(?:\/)?$/, nav: 'student', view: () => import('./views/student-home.js') },
  { re: /^#\/teacher$/, nav: 'teacher', view: () => import('./views/teacher-dashboard.js') },
  { re: /^#\/library$/, nav: 'library', view: () => import('./views/library.js') },
  { re: /^#\/study\/([\w-]+)$/, nav: 'study', view: () => import('./views/study.js') },
  { re: /^#\/dictation\/([\w-]+)$/, nav: 'training', view: () => import('./views/dictation.js') },
  { re: /^#\/training\/([\w-]+)(?:\/(listening|listen|cloze|shadow|recall))?$/, nav: 'training', view: () => import('./training/training.js') },
  { re: /^#\/reading(?:\/([\w-]+))?$/, nav: 'reading', view: () => import('./views/reading.js') },
  { re: /^#\/review$/, nav: 'review', view: () => import('./views/review.js') },
  { re: /^#\/vocab$/, nav: 'vocab', view: () => import('./views/vocab.js') },
  { re: /^#\/recite$/, nav: 'recite', view: () => import('./views/recite.js') },
  { re: /^#\/stats$/, nav: 'stats', view: () => import('./views/stats.js') },
  { re: /^#\/manage$/, nav: 'manage', view: () => import('./views/manage.js') },
];

const viewEl = document.getElementById('view');

function setActiveNav(name) {
  document.querySelectorAll('#nav a').forEach((a) => {
    a.classList.toggle('active', a.dataset.nav === name);
  });
}

// 学生模式导航裁剪：有学生 token 时隐藏教师向入口（文库/统计/内容管理，保留训练/生词本/背词/复习），
// token 清除后恢复。每次 route() 开头按 token 现状刷新（含 hashchange 与首次装载）。
const STUDENT_HIDDEN_NAVS = new Set(['library', 'stats', 'manage']);

// 公网部署（GitHub Pages 等）：无本地后端，「今日/文库/统计/内容管理」等本地版
// 页面不可用——学生模式恒开（导航裁剪），路由守卫只放行学生/教师可达页面。
const IS_LOCAL_HOST = ['127.0.0.1', 'localhost'].includes(location.hostname);
const PUBLIC_ALLOWED_RE = /^#\/(student|teacher|training|vocab|recite)/;

function applyStudentNavMode() {
  const student = IS_LOCAL_HOST ? Boolean(getCachedToken()) : true;
  const hidden = IS_LOCAL_HOST ? STUDENT_HIDDEN_NAVS : new Set([...STUDENT_HIDDEN_NAVS, 'today']);
  document.querySelectorAll('#nav a').forEach((a) => {
    if (hidden.has(a.dataset.nav)) a.style.display = student ? 'none' : '';
  });
}

async function route() {
  applyStudentNavMode();

  // 公网路由守卫：未登录访客一律先注册；已登录学生只放行学生/教师可达页面
  if (!IS_LOCAL_HOST && !PUBLIC_ALLOWED_RE.test(location.hash || '#/')) {
    location.replace('#/student');
    return;
  }

  // 默认路由：无 hash 或 '#/' 时，有学生身份则进学生首页；公网无身份进注册页
  if (!location.hash || location.hash === '#/') {
    if (getCachedToken() || !IS_LOCAL_HOST) {
      location.replace('#/student');
      return;
    }
  }

  let hash = location.hash || '#/today';

  // #/study 无 id：回到上次精听或今日
  if (hash === '#/study') {
    const last = lastEpisode();
    location.replace(last ? `#/study/${last}` : (IS_LOCAL_HOST ? '#/today' : '#/student'));
    return;
  }

  // #/training 无参（顶栏「训练」）：回到上次训练集或今日
  if (hash === '#/training') {
    const last = lastEpisode();
    location.replace(last ? `#/training/${last}` : (IS_LOCAL_HOST ? '#/today' : '#/student'));
    return;
  }

  const matched = routes.map((r) => ({ r, m: hash.match(r.re) })).find((x) => x.m);

  runDestroy();
  window.scrollTo({ top: 0 });

  if (!matched) {
    setActiveNav('');
    viewEl.innerHTML = `<section class="card"><p class="empty">页面不存在：${esc(hash)}
      <br><a href="#/today">回今日</a></p></section>`;
    return;
  }

  setActiveNav(matched.r.nav);
  viewEl.innerHTML = '<section class="card"><p class="muted">正在加载…</p></section>';
  let viewMod;
  try {
    viewMod = await matched.r.view();   // 惰性工厂：返回 Promise<module>，import 自带缓存
  } catch (err) {
    console.error(err);
    viewEl.innerHTML = `<section class="card"><p class="empty">页面加载失败，请重试
      <br><a href="#/today">回今日</a></p></section>`;
    return;
  }
  try {
    await viewMod.render(viewEl, matched.m[1]);
  } catch (err) {
    console.error(err);
    viewEl.innerHTML = `<section class="card"><p>页面渲染出错：${esc(err.message)}</p></section>`;
  }
}

initUiControls();   // 全站字号/主题：装载持久值并渲染顶栏控件（路由初始化前完成，避免首屏闪默认值）
initCheckinReporter();   // 学生打卡打点：监听共享音频计时心跳上报（无学生身份时内部静默不启用）
window.addEventListener('hashchange', route);
route();
