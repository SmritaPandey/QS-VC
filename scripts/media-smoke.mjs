#!/usr/bin/env node
/**
 * Run from a client with npm dependencies and trusted Chrome TLS. Use a dedicated,
 * empty test meeting with camera, microphone and guest presentation allowed.
 * Set QSVC_URL to its expected HTTPS origin, QSVC_SMOKE_TOKEN to its host's short-lived
 * session and QSVC_SMOKE_GUEST_URL to a fresh one-use guest link via the test runner's
 * secret store. Run node scripts/media-smoke.mjs separately on each network.
 * Consumes the link and admits only the randomly named test guest. No device capture.
 * Optional PUPPETEER_EXECUTABLE_PATH selects a locally installed Chrome.
 */
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer';

export function targets(origin, link) {
    const site = new URL(origin);
    const guest = new URL(link);
    if (site.protocol !== 'https:' || site.username || site.password || site.pathname !== '/' ||
        site.search || site.hash || guest.origin !== site.origin || guest.username || guest.password ||
        !/^\/meeting\/[a-z0-9-]+\/preview$/i.test(guest.pathname) ||
        !/^[\w-]{32}$/.test(guest.searchParams.get('guest') || '') ||
        guest.searchParams.size !== 1 || guest.hash) throw new Error('Invalid meeting test configuration');
    return { host: site.origin + guest.pathname, guest: guest.href };
}

async function openClient(browser, url, token) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.evaluateOnNewDocument((origin, session) => {
        if (window.top !== window || location.origin !== origin) return;
        if (session) sessionStorage.setItem('token', session);
        // Only replace the OS picker. The app still publishes via its real SFU and encryption path.
        navigator.mediaDevices.getDisplayMedia = async () => {
            const canvas = document.createElement('canvas');
            canvas.width = 640; canvas.height = 360;
            const ctx = canvas.getContext('2d');
            const stream = canvas.captureStream(12);
            let red = false;
            const timer = setInterval(() => {
                if (!stream.active) return clearInterval(timer);
                ctx.fillStyle = (red = !red) ? '#ff0000' : '#0000ff';
                ctx.fillRect(0, 0, 640, 360);
            }, 350);
            return stream;
        };
    }, new URL(url).origin, token);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(token ? '.btn-join-meeting' : '.guest-banner-valid', { visible: true });
    await page.evaluate(() => document.querySelector('.cookie-actions button:nth-child(2)')?.click());
    await page.waitForFunction(() => document.querySelector('video.video-preview')?.videoWidth > 0);
    return page;
}

async function receiveVideo(page, screen = false) {
    await page.waitForFunction((isScreen) => {
        const selector = isScreen ? '.is-sharing' : ':not(.is-sharing)';
        const video = document.querySelector('.video-tile:not(.local)' + selector + ' video:not(.hidden)');
        if (!video?.videoWidth || video.paused || video.readyState < 2 || !video.getClientRects().length) return false;
        if (!isScreen) return video.getVideoPlaybackQuality().totalVideoFrames > 5;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, 1, 1);
        const [red, , blue] = ctx.getImageData(0, 0, 1, 1).data;
        if (Math.abs(red - blue) < 140) return false;
        const colour = red > blue ? 'red' : 'blue';
        const previous = video.dataset.testColour;
        video.dataset.testColour = colour;
        return !!previous && previous !== colour;
    }, { polling: 100 }, screen);
}

async function receiveAudio(page) {
    await page.waitForFunction(() => {
        const audio = document.querySelector('.qs-remote-audio audio');
        if (!audio?.srcObject?.active || audio.paused || audio.muted || !audio.volume) return false;
        if (!audio.testMeter) {
            const context = new AudioContext();
            const meter = context.createAnalyser();
            context.createMediaStreamSource(audio.srcObject).connect(meter);
            audio.testMeter = meter;
            void context.resume();
        }
        const samples = new Float32Array(audio.testMeter.fftSize);
        audio.testMeter.getFloatTimeDomainData(samples);
        return samples.some(sample => Math.abs(sample) > 0.005);
    }, { polling: 40 });
}

async function main() {
    let stage = 'HTTPS origin, host token and guest link configuration';
    const browsers = [];
    try {
        const { QSVC_URL, QSVC_SMOKE_TOKEN, QSVC_SMOKE_GUEST_URL, ...env } = process.env;
        const urls = targets(QSVC_URL, QSVC_SMOKE_GUEST_URL);
        if (!QSVC_SMOKE_TOKEN) throw new Error();
        const name = 'QA-' + randomUUID().slice(0, 12);
        // Separate browser processes keep each camera foregrounded, with no shared storage.
        for (const role of ['host', 'guest']) {
            stage = role + ' test browser launch';
            browsers.push(await puppeteer.launch({ headless: true, env, args: [
                '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
                '--autoplay-policy=no-user-gesture-required', '--mute-audio',
            ] }));
        }
        stage = 'host sign-in and meeting start';
        const host = await openClient(browsers[0], urls.host, QSVC_SMOKE_TOKEN);
        await host.click('.btn-join-meeting');
        await host.waitForSelector('.video-tile.local .qs-role', { visible: true });
        stage = 'guest link validation and preview';
        const guest = await openClient(browsers[1], urls.guest);
        await guest.locator('#display-name').fill(name);
        await guest.click('.btn-join-meeting');
        stage = 'guest admission';
        await host.waitForFunction(expected => {
            const knock = document.querySelector('.meeting-knock');
            if (!knock) return !!document.querySelector('.video-tile:not(.local) .tile-name') &&
                document.querySelector('.video-tile:not(.local) .tile-name').textContent === expected;
            const admit = knock.querySelector('button.btn-outline');
            if (knock.querySelector('strong')?.textContent !== expected || admit?.textContent !== 'Admit') return false;
            admit.click();
            return true;
        }, {}, name);
        await guest.waitForSelector('.video-tile:not(.local)', { visible: true });
        console.log('PASS guest joined the host meeting');
        for (const page of [host, guest]) {
            await page.evaluate(() => document.querySelector('.control-bar [aria-label="Unmute"]')?.click());
        }
        for (const [sender, receiver, direction] of [[host, guest, 'host to guest'], [guest, host, 'guest to host']]) {
            stage = 'remote camera ' + direction;
            await receiveVideo(receiver);
            console.log('PASS decoded camera frames', direction);
            stage = 'remote audio ' + direction;
            await receiveAudio(receiver);
            console.log('PASS non-silent remote audio', direction);
            stage = 'shared screen ' + direction;
            await sender.click('.control-bar [aria-label="Open sharing options"]');
            await sender.locator('.share-screen-btn-primary').click();
            await receiveVideo(receiver, true);
            console.log('PASS changing presentation pixels', direction);
            stage = 'stop sharing and restore camera ' + direction;
            await sender.click('.control-bar [aria-label="Stop sharing"]');
            await receiver.waitForSelector('.video-tile.is-sharing', { hidden: true });
            await receiveVideo(receiver);
            console.log('PASS presentation stopped and camera visible', direction);
        }
    } catch {
        // Browser exceptions can include the full guest credential in a navigation URL.
        console.error('FAIL', stage);
        process.exitCode = 1;
    } finally {
        await Promise.allSettled(browsers.map(browser => browser.close()));
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
