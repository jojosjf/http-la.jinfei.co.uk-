// Panini checklist 监控：打开 checklist 页面，像访客一样逐级读取
// Sport → Year → Brand → Program 下拉选项，和上次记录对比，有新增就发邮件。
import { chromium } from 'playwright';
import nodemailer from 'nodemailer';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const CONFIG = {
  url: process.env.CHECKLIST_URL || 'https://www.paniniamerica.net/checklist.html',
  stateFile: process.env.STATE_FILE || path.join(HERE, 'state', 'seen.json'),
  // 每个 Sport 只看最新的几个年份，避免每次把历史全部点一遍
  yearsPerSport: Number(process.env.YEARS_PER_SPORT || 2),
  // 只监控部分 Sport 时填写，逗号分隔，例如 "Basketball,Football"；留空 = 全部
  sports: (process.env.SPORTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  dryRun: process.env.DRY_RUN === '1',
  smtp: {
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: Number(process.env.SMTP_PORT || 465),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
  },
  mailTo: process.env.MAIL_TO || process.env.SMTP_USER || '',
};

const LEVELS = { sport: 'activity_type', year: 'year_type', brand: 'brand_type', program: 'program_type' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (e) => [e.sport, e.year, e.brand, e.program].join(' | ');

async function readOptions(page, level) {
  return page.evaluate((level) => {
    const btn = document.getElementById('close-dropdown-' + level);
    const items = btn?.parentElement?.querySelectorAll('ul li') ?? [];
    return Array.from(items)
      .map((li) => (li.textContent || '').replace(/\s+/g, ' ').trim())
      .filter((t) => t && !/^no data found$/i.test(t));
  }, level);
}

async function selectedLabel(page, level) {
  return page.evaluate((level) => {
    const p = document.querySelector('#close-dropdown-' + level + ' p');
    return (p?.textContent || '').replace(/\s+/g, ' ').trim();
  }, level);
}

// 页面每选一级都会去请求下一级的数据，等它安静下来再读
async function settle(page) {
  await sleep(300);
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
}

async function select(page, level, label) {
  const clicked = await page.evaluate(({ level, label }) => {
    const btn = document.getElementById('close-dropdown-' + level);
    const li = Array.from(btn?.parentElement?.querySelectorAll('ul li') ?? [])
      .find((li) => (li.textContent || '').replace(/\s+/g, ' ').trim() === label);
    if (!li) return false;
    let target = li;
    while (target.firstElementChild) target = target.firstElementChild;
    target.click();
    return true;
  }, { level, label });
  if (!clicked) throw new Error(`下拉 ${level} 里找不到选项 "${label}"`);
  await settle(page);
  const shown = await selectedLabel(page, level);
  if (shown.toLowerCase() !== label.toLowerCase()) {
    throw new Error(`选择 "${label}" 后页面显示的是 "${shown}"`);
  }
}

// 读下一级选项。如果和上一次读到的一模一样，可能是页面还没刷新，多等一下再确认
async function readFresh(page, level, previous) {
  let opts = await readOptions(page, level);
  if (opts.length === 0 || (previous && opts.join('\n') === previous.join('\n'))) {
    await sleep(2000);
    await settle(page);
    opts = await readOptions(page, level);
  }
  return opts;
}

function newestYears(years, count) {
  const yearNum = (y) => Number((y.match(/\d{4}/) || ['0'])[0]);
  return [...years].sort((a, b) => yearNum(b) - yearNum(a) || b.localeCompare(a)).slice(0, count);
}

async function crawl() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const found = [];
  const errors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
    // 记录浏览器控制台里网站自身请求的失败信息，读不到数据时用来说明原因
    const failedLoads = new Set();
    page.on('console', (msg) => {
      const url = (msg.location()?.url || '').split('?')[0];
      if (msg.type() === 'error' && /Failed to load resource/.test(msg.text()) && /paniniamerica\.net/.test(url)) {
        failedLoads.add(`${url} → ${msg.text().replace('Failed to load resource: ', '')}`);
      }
    });
    await page.goto(CONFIG.url, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // 页面拿到 Sport 列表后不会自己重绘，要等一次窗口尺寸变化才显示出来
    let sports = [];
    for (let i = 0; i < 30 && sports.length === 0; i++) {
      await sleep(1000);
      await page.setViewportSize({ width: 1280 + (i % 2), height: 1400 });
      await sleep(200);
      sports = await readOptions(page, LEVELS.sport);
    }
    if (sports.length === 0) {
      const why = failedLoads.size ? `。网站请求失败：${[...failedLoads].join('; ')}` : '';
      throw new Error('页面打开了，但 "Select Sport" 下拉一直是空的，没有读到任何数据' + why);
    }
    if (CONFIG.sports.length) sports = sports.filter((s) => CONFIG.sports.includes(s.toLowerCase()));
    console.log(`Sport: ${sports.join(', ')}`);

    for (const sport of sports) {
      try {
        await select(page, LEVELS.sport, sport);
        const years = newestYears(await readFresh(page, LEVELS.year), CONFIG.yearsPerSport);
        for (const year of years) {
          await select(page, LEVELS.year, year);
          const brands = await readFresh(page, LEVELS.brand);
          let previousPrograms = null;
          for (const brand of brands) {
            await select(page, LEVELS.brand, brand);
            const programs = await readFresh(page, LEVELS.program, previousPrograms);
            previousPrograms = programs;
            for (const program of programs) found.push({ sport, year, brand, program });
          }
          console.log(`  ${sport} ${year}: ${brands.length} 个 Brand`);
        }
      } catch (err) {
        errors.push(`${sport}: ${err.message}`);
        console.error(`  ${sport} 出错：${err.message}`);
      }
    }
  } finally {
    await browser.close();
  }
  return { found, errors };
}

async function loadState() {
  try {
    return JSON.parse(await fs.readFile(CONFIG.stateFile, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function saveState(keys) {
  await fs.mkdir(path.dirname(CONFIG.stateFile), { recursive: true });
  const state = { updated: new Date().toISOString(), keys: [...keys].sort() };
  await fs.writeFile(CONFIG.stateFile, JSON.stringify(state, null, 2) + '\n');
}

async function sendMail(subject, text) {
  if (CONFIG.dryRun) {
    const info = await nodemailer.createTransport({ jsonTransport: true })
      .sendMail({ from: 'dry-run@example.com', to: 'dry-run@example.com', subject, text });
    console.log('[DRY_RUN] 不实际发送，邮件内容：\n' + JSON.stringify(JSON.parse(info.message), null, 2));
    return;
  }
  if (!CONFIG.smtp.user || !CONFIG.smtp.pass || !CONFIG.mailTo) {
    throw new Error('没有配置 SMTP_USER / SMTP_PASS，无法发邮件');
  }
  const transport = nodemailer.createTransport({
    host: CONFIG.smtp.host,
    port: CONFIG.smtp.port,
    secure: CONFIG.smtp.port === 465,
    auth: { user: CONFIG.smtp.user, pass: CONFIG.smtp.pass },
  });
  await transport.sendMail({ from: CONFIG.smtp.user, to: CONFIG.mailTo, subject, text });
  console.log(`邮件已发送：${subject}`);
}

function formatEntries(entries) {
  return entries.map((e) => `• ${e.year} ${e.brand} — ${e.program}（${e.sport}）`).join('\n');
}

async function main() {
  const { found, errors } = await crawl();
  if (found.length === 0) {
    throw new Error(`没有读到任何 checklist。${errors.join('; ')}`);
  }

  const state = await loadState();
  const seen = new Set(state?.keys ?? []);
  const fresh = found.filter((e) => !seen.has(keyOf(e)));
  console.log(`本次读到 ${found.length} 个，其中新增 ${fresh.length} 个`);

  if (!state) {
    await sendMail(
      'Panini checklist 监控已启动',
      `监控已开始运行，当前记录了 ${found.length} 个 checklist 作为基准。\n之后有新的 checklist 出现会发邮件通知。\n\n${CONFIG.url}`,
    );
  } else if (fresh.length > 0) {
    await sendMail(
      `Panini 新 checklist：${fresh.length} 个`,
      `发现 ${fresh.length} 个新的 checklist：\n\n${formatEntries(fresh)}\n\n查看：${CONFIG.url}`,
    );
  }

  // 邮件发出去之后才记录，发信失败的话下次还会再通知
  for (const e of found) seen.add(keyOf(e));
  await saveState(seen);

  if (errors.length) {
    throw new Error(`部分 Sport 读取失败：${errors.join('; ')}`);
  }
}

main().catch((err) => {
  console.error('运行失败：' + err.message);
  process.exit(1);
});
