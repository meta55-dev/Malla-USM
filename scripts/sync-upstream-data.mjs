#!/usr/bin/env node
/**
 * Script de Sincronización Híbrida de Datos Académicos USM
 *
 * Descarga (con reintentos, timeout y fallback a CDN jsDelivr) y verifica la
 * integridad (JSON válido + validación de esquema + hash MD5) de los catálogos
 * pre-compilados desde el repositorio upstream `AlvinIsCrack/horario-usm`
 * hacia `public/data/`.
 *
 * Si algún archivo no ha cambiado, se omite su reescritura.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'public', 'data');

const UPSTREAM_BASES = [
  {
    name: 'raw.githubusercontent.com',
    baseUrl: 'https://raw.githubusercontent.com/AlvinIsCrack/horario-usm/main/src/lib/data',
  },
  {
    name: 'cdn.jsdelivr.net',
    baseUrl: 'https://cdn.jsdelivr.net/gh/AlvinIsCrack/horario-usm@main/src/lib/data',
  },
];

const FILES_TO_SYNC = [
  'metadata.json',
  'horario_asignaturas.json',
  'planes_carreras.json',
  'programas_academicos.json',
  'professors_view.json',
];

function computeMd5(content) {
  return crypto.createHash('md5').update(content).digest('hex');
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchTextWithRetry(url, maxAttempts = 3, timeoutMs = 30_000) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Meta55-USM-Sync/1.2',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (response.ok) {
        return await response.text();
      }

      const httpError = new Error(`HTTP ${response.status} al descargar ${url}`);
      const isRetryableStatus = response.status === 429 || response.status >= 500;
      if (!isRetryableStatus) {
        httpError.nonRetryable = true;
        throw httpError;
      }
      lastError = httpError;
    } catch (err) {
      if (err && err.nonRetryable) {
        throw err;
      }
      lastError = err;
    }

    if (attempt < maxAttempts) {
      await sleep(1000 * attempt);
    }
  }
  throw lastError;
}

async function downloadWithFallback(filename) {
  const errors = [];
  for (const upstream of UPSTREAM_BASES) {
    const url = `${upstream.baseUrl}/${filename}`;
    try {
      const rawText = await fetchTextWithRetry(url);
      return { rawText, source: upstream.name };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      errors.push(`${upstream.name}: ${reason}`);
      console.warn(`⚠️  Fallo en ${upstream.name} para ${filename}: ${reason}`);
    }
  }
  throw new Error(`No se pudo descargar ${filename} desde ningún origen (${errors.join(' | ')})`);
}

function validateSchema(filename, parsed) {
  if (filename === 'planes_carreras.json') {
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error('planes_carreras.json debe ser un array no vacío de carreras');
    }
    const sample = parsed[0];
    if (!isPlainObject(sample) || !sample.código || !sample.nombre || !sample.sede) {
      throw new Error('planes_carreras.json no contiene la estructura esperada (código, nombre, sede)');
    }
  } else if (filename === 'horario_asignaturas.json') {
    if (!isPlainObject(parsed) || Object.keys(parsed).length === 0) {
      throw new Error('horario_asignaturas.json debe ser un objeto no vacío con sedes');
    }
    const hasNestedSedeData = Object.values(parsed).some(
      (sedeObj) => isPlainObject(sedeObj) && Object.keys(sedeObj).length > 0
    );
    if (!hasNestedSedeData) {
      throw new Error('horario_asignaturas.json no contiene datos de jornadas dentro de las sedes');
    }
  } else if (filename === 'programas_academicos.json') {
    if (!isPlainObject(parsed) || Object.keys(parsed).length === 0) {
      throw new Error('programas_academicos.json debe ser un objeto no vacío por sedes');
    }
  } else if (filename === 'professors_view.json') {
    if (!isPlainObject(parsed) || Object.keys(parsed).length === 0) {
      throw new Error('professors_view.json debe ser un objeto no vacío de profesores');
    }
  } else if (filename === 'metadata.json') {
    if (!isPlainObject(parsed)) {
      throw new Error('metadata.json debe ser un objeto JSON válido');
    }
  }
}

async function syncFile(filename) {
  const destPath = path.join(DATA_DIR, filename);

  console.log(`📡 Descargando ${filename}...`);
  const { rawText, source } = await downloadWithFallback(filename);

  // Validar que sea JSON íntegro antes de tocar disco
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`El archivo descargado ${filename} no es un JSON válido: ${err.message}`);
  }

  validateSchema(filename, parsed);

  // Serializar de forma compacta para ahorrar espacio en el repositorio y acelerar la carga
  const serialized = JSON.stringify(parsed);
  const newHash = computeMd5(serialized);
  const sizeKb = (Buffer.byteLength(serialized, 'utf-8') / 1024).toFixed(1);

  if (fs.existsSync(destPath)) {
    const existingContent = fs.readFileSync(destPath, 'utf-8');
    const oldHash = computeMd5(existingContent);
    if (oldHash === newHash) {
      console.log(`⏭️  [SIN CAMBIOS] ${filename} (MD5: ${newHash.slice(0, 8)}, origen: ${source})`);
      return {
        filename,
        status: 'unchanged',
        sizeKb,
        hash: newHash,
        source,
        parsed,
      };
    }
  }

  const tmpPath = `${destPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf-8');
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignorar fallo al limpiar temporal
    }
    throw err;
  }

  console.log(`✅ [ACTUALIZADO] ${filename} (${sizeKb} KB, MD5: ${newHash.slice(0, 8)}, origen: ${source})`);
  return {
    filename,
    status: 'updated',
    sizeKb,
    hash: newHash,
    source,
    parsed,
  };
}

function writeStepSummary(results, metadata) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const lines = [
    '### Sincronización de Catálogos USM (`AlvinIsCrack/horario-usm`)',
    '',
  ];

  if (metadata) {
    const genIso = metadata.generatedAt?.iso ?? 'desconocido';
    const totalAsig = metadata.stats?.totalAsignaturas ?? 'N/A';
    const totalPar = metadata.stats?.totalParalelos ?? 'N/A';
    lines.push(
      `- **Generado upstream:** \`${genIso}\``,
      `- **Asignaturas:** ${totalAsig} | **Paralelos:** ${totalPar}`,
      ''
    );
  }

  lines.push(
    '| Archivo | Estado | Tamaño | MD5 | Origen |',
    '| --- | --- | ---: | --- | --- |'
  );

  for (const r of results) {
    const badge =
      r.status === 'updated'
        ? 'Actualizado'
        : r.status === 'unchanged'
          ? 'Sin cambios'
          : `Error (${r.error ?? 'fallo'})`;
    const size = r.sizeKb ? `${r.sizeKb} KB` : '-';
    const hash = r.hash ? `\`${r.hash.slice(0, 8)}\`` : '-';
    const src = r.source ? `\`${r.source}\`` : '-';
    lines.push(`| \`${r.filename}\` | ${badge} | ${size} | ${hash} | ${src} |`);
  }

  lines.push('');
  try {
    fs.appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf-8');
  } catch (err) {
    console.warn(`⚠️  No se pudo escribir GITHUB_STEP_SUMMARY: ${err.message}`);
  }
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });

  let updatedCount = 0;
  let capturedMetadata = null;
  const results = [];

  for (const filename of FILES_TO_SYNC) {
    try {
      const result = await syncFile(filename);
      if (result.status === 'updated') updatedCount++;
      if (filename === 'metadata.json') {
        capturedMetadata = result.parsed;
      }
      results.push({
        filename: result.filename,
        status: result.status,
        sizeKb: result.sizeKb,
        hash: result.hash,
        source: result.source,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`❌ Error sincronizando ${filename}:`, message);
      results.push({
        filename,
        status: 'error',
        error: message,
      });
      process.exitCode = 1;
    }
  }

  writeStepSummary(results, capturedMetadata);
  console.log(`\n✨ Sincronización finalizada. Archivos modificados: ${updatedCount}/${FILES_TO_SYNC.length}`);
}

main();
