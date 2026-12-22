#!/usr/bin/env node
// What every published Instagram feed post and Reel reached. Reads only: it posts and changes nothing.
//
//   node bin/stats.mjs collect OUT             read the numbers, write them encrypted to OUT
//   node bin/stats.mjs open IN PRIVATE_KEY     decrypt IN and print it as CSV
//
// This repository is public, so its logs and artifacts are too. The numbers are therefore encrypted
// to bin/stats-public.pem, and the log says only how many posts were read. The private key stays on
// the Mac: ~/Library/Application Support/nesso-social/stats-private.pem
//
// Views, reach, saves and shares need instagram_business_manage_insights (or instagram_manage_insights
// for a Facebook-format key). Without it a post still gives its likes and comments.
// Stories are left out: Instagram keeps their numbers for 24 hours.

import { readFileSync, writeFileSync } from 'node:fs';
import { constants, createCipheriv, createDecipheriv, privateDecrypt, publicEncrypt, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CHANNELS, accountIdFor, api, igAccount } from './social.mjs';

const METRICS = ['views', 'reach', 'saved', 'shares'];
const COLUMNS = ['channel', 'id', 'publishedAt', 'permalink', 'likes', 'comments', ...METRICS];
const OAEP = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };

export function seal(text, publicKey) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const wrapped = publicEncrypt({ key: publicKey, ...OAEP }, key);
  return JSON.stringify(Object.fromEntries(Object.entries({ wrapped, iv, tag: cipher.getAuthTag(), data }).map(([k, v]) => [k, v.toString('base64')])));
}

export function unseal(sealed, privateKey) {
  const box = Object.fromEntries(Object.entries(JSON.parse(sealed)).map(([k, v]) => [k, Buffer.from(v, 'base64')]));
  const decipher = createDecipheriv('aes-256-gcm', privateDecrypt({ key: privateKey, ...OAEP }, box.wrapped), box.iv);
  decipher.setAuthTag(box.tag);
  return Buffer.concat([decipher.update(box.data), decipher.final()]).toString('utf8');
}

/** An absent number is an empty cell, never 0: "not readable" and "nobody saw it" are different. */
export function toCsv(rows) {
  const cell = (v) => (v === undefined || v === null ? '' : `"${String(v).replaceAll('"', '""')}"`);
  return [COLUMNS.join(','), ...rows.map((r) => COLUMNS.map((c) => cell(r[c])).join(','))].join('\n');
}

export async function collect(published, env = process.env) {
  const rows = [];
  for (const [name, channel] of Object.entries(CHANNELS)) {
    if (channel.platform !== 'instagram') continue;
    const posts = Object.entries(published).filter(([, p]) => p.channel === name && p.mediaId && !p.permalink?.includes('/stories/'));
    const token = env[channel.token];
    if (!token) {
      console.log(`${name}: no ${channel.token}, ${posts.length} posts skipped`);
      continue;
    }
    const { base } = await igAccount(token, accountIdFor(name));
    let read = 0;
    let insights = 0;
    const problems = new Set();
    for (const [id, post] of posts) {
      const row = { channel: name, id, publishedAt: post.publishedAt, permalink: post.permalink };
      try {
        const media = await api('GET', `${base}/${post.mediaId}`, { fields: 'like_count,comments_count', access_token: token });
        Object.assign(row, { likes: media.like_count, comments: media.comments_count });
        read += 1;
      } catch (error) {
        problems.add(error.message.replaceAll(post.mediaId, '<id>'));
      }
      try {
        const got = await api('GET', `${base}/${post.mediaId}/insights`, { metric: METRICS.join(','), access_token: token });
        for (const m of got.data ?? []) row[m.name] = m.values?.[0]?.value ?? m.total_value?.value;
        insights += 1;
      } catch (error) {
        problems.add(error.message.replaceAll(post.mediaId, '<id>'));
      }
      rows.push(row);
    }
    console.log(`${name}: ${posts.length} posts, likes read for ${read}, views and reach read for ${insights}`);
    for (const p of problems) console.log(`  ${p}`);
  }
  return rows;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, a, b] = process.argv.slice(2);
  if (command === 'collect' && a) {
    const published = JSON.parse(readFileSync(new URL('../published.json', import.meta.url), 'utf8'));
    writeFileSync(a, seal(toCsv(await collect(published)), readFileSync(new URL('./stats-public.pem', import.meta.url))));
  } else if (command === 'open' && a && b) {
    console.log(unseal(readFileSync(a, 'utf8'), readFileSync(b)));
  } else {
    console.error('usage: stats.mjs collect OUT | open IN PRIVATE_KEY');
    process.exitCode = 1;
  }
}
