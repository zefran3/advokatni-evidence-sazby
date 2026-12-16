import fs from 'node:fs';
import path from 'node:path';

const CNB_PAGE_URL =
  'https://www.cnb.cz/cs/casto-kladene-dotazy/Jak-se-vyvijela-dvoutydenni-repo-sazba-CNB/';
const JSON_FILE_PATH = path.resolve(process.cwd(), 'statutory-interest-rates.json');
const STATUTORY_MARKUP = 8; // § 2 nařízení vlády č. 351/2013 Sb.

function getPragueTodayIso() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Prague',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function parseDateToIso(raw) {
  const s = raw.trim();

  // Formát YYYYMMDD (častý v TXT exportech ČNB)
  if (/^\d{8}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }

  // Formát YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return s;
  }

  // Formát DD.MM.YYYY (i s případnými mezerami, např. 1. 7. 2026)
  const czMatch = s.match(/^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})$/);
  if (czMatch) {
    const day = czMatch[1].padStart(2, '0');
    const month = czMatch[2].padStart(2, '0');
    const year = czMatch[3];
    return `${year}-${month}-${day}`;
  }

  return null;
}

function parseRate(raw) {
  const cleaned = raw.replace(/%/g, '').replace(/\s+/g, '').replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(cleaned)) {
    return null;
  }
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

function parseTxtHistory(text) {
  const entries = [];
  const lines = text.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Oddělovač |, ;, tabulátor nebo mezery
    const parts = trimmed.includes('|')
      ? trimmed.split('|')
      : trimmed.includes(';')
        ? trimmed.split(';')
        : trimmed.includes('\t')
          ? trimmed.split('\t')
          : trimmed.split(/\s+/);

    if (parts.length < 2) continue;

    const date = parseDateToIso(parts[0]);
    const rate = parseRate(parts[1]);
    if (date && rate !== null) {
      entries.push({ date, rate });
    }
  }

  return entries;
}

function parseHtmlTableHistory(html) {
  const entries = [];
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const cellRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;

  let rowMatch;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const cells = [];
    let cellMatch;
    while ((cellMatch = cellRegex.exec(rowMatch[1])) !== null) {
      const text = cellMatch[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
      cells.push(text);
    }
    if (cells.length >= 2) {
      const date = parseDateToIso(cells[0]);
      const rate = parseRate(cells[1]);
      if (date && rate !== null) {
        entries.push({ date, rate });
      }
    }
  }

  return entries;
}

async function fetchCnbRepoHistory() {
  const pageRes = await fetch(CNB_PAGE_URL, {
    headers: { 'User-Agent': 'advokatni-evidence-sazby-updater/1.0' },
  });
  if (!pageRes.ok) {
    throw new Error(`Nepodařilo se načíst stránku ČNB (HTTP ${pageRes.status}).`);
  }
  const html = await pageRes.text();

  // Pokus 1: najít přímý odkaz na .txt soubor na stránce ČNB
  const txtLinkMatch = html.match(/href=["']([^"']+\.txt)["']/i);
  if (txtLinkMatch) {
    const txtUrl = new URL(txtLinkMatch[1], CNB_PAGE_URL).toString();
    console.log(`Nalezen TXT soubor ČNB: ${txtUrl}`);
    const txtRes = await fetch(txtUrl, {
      headers: { 'User-Agent': 'advokatni-evidence-sazby-updater/1.0' },
    });
    if (txtRes.ok) {
      const txtContent = await txtRes.text();
      const parsed = parseTxtHistory(txtContent);
      if (parsed.length >= 20) {
        return parsed;
      }
      console.warn(`TXT soubor obsahoval jen ${parsed.length} platných řádků, zkouším HTML tabulku.`);
    }
  }

  // Pokus 2: záložní čtení přímo z HTML tabulky
  const htmlParsed = parseHtmlTableHistory(html);
  if (htmlParsed.length >= 20) {
    console.log(`Načteno ${htmlParsed.length} záznamů z HTML tabulky ČNB.`);
    return htmlParsed;
  }

  throw new Error('Nepodařilo se extrahovat platnou historii 2T repo sazeb z webu ČNB.');
}

async function main() {
  const todayIso = getPragueTodayIso();
  const [yearStr, monthStr] = todayIso.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);

  const half = month <= 6 ? 1 : 2;
  const version = `${year}-H${half}`;
  const periodStart = half === 1 ? `${year}-01-01` : `${year}-07-01`;
  const prevPeriodEnd = half === 1 ? `${year - 1}-12-31` : `${year}-06-30`;
  const label = `${half}. pololetí ${year}`;

  const history = await fetchCnbRepoHistory();
  history.sort((a, b) => a.date.localeCompare(b.date));

  // Najdi nejnovější 2T repo sazbu platnou k 1. dni aktuálního pololetí
  let activeEntry = null;
  for (const item of history) {
    if (item.date <= periodStart) {
      activeEntry = item;
    } else {
      break;
    }
  }

  if (!activeEntry) {
    throw new Error(`Pro datum ${periodStart} nebyla v datech ČNB nalezena žádná 2T repo sazba.`);
  }

  const repoRate = activeEntry.rate;
  if (repoRate < 0 || repoRate > 50) {
    throw new Error(`Podezřelá hodnota 2T repo sazby z ČNB: ${repoRate} %.`);
  }

  const statutoryRate = Number((repoRate + STATUTORY_MARKUP).toFixed(2));
  console.log(
    `Období ${version} (od ${periodStart}): 2T repo = ${repoRate} % (platná od ${activeEntry.date}) -> zákonný úrok = ${statutoryRate} %.`
  );

  const rawJson = fs.readFileSync(JSON_FILE_PATH, 'utf8');
  const data = JSON.parse(rawJson);

  if (!Array.isArray(data.rates)) {
    throw new Error('Soubor statutory-interest-rates.json nemá platné pole "rates".');
  }

  const existingIndex = data.rates.findIndex((r) => r.from === periodStart);

  if (existingIndex !== -1) {
    const existing = data.rates[existingIndex];
    if (
      existing.repoRate === repoRate &&
      existing.statutoryRate === statutoryRate &&
      data.version === version
    ) {
      console.log(`Období ${version} je v JSONu již aktuální. Bez změn.`);
      return;
    }

    data.rates[existingIndex] = {
      ...existing,
      repoRate,
      statutoryRate,
      label,
    };
  } else {
    if (data.rates.length > 0 && data.rates[0].to === null && data.rates[0].from < periodStart) {
      data.rates[0].to = prevPeriodEnd;
    }

    data.rates.unshift({
      from: periodStart,
      to: null,
      repoRate,
      statutoryRate,
      label,
    });
  }

  data.version = version;
  data.updatedAt = todayIso;

  fs.writeFileSync(JSON_FILE_PATH, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  console.log(`Soubor statutory-interest-rates.json byl úspěšně aktualizován na verzi ${version}.`);
}

main().catch((err) => {
  console.error('Chyba při aktualizaci sazeb:', err.message);
  process.exit(1);
});
