const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { readFile } = require('node:fs/promises');

test('コーディングと描画の作業ファイル', async t => {
    const base = process.env.LESSON_URL || 'http://127.0.0.1:19020/';
    const browser = await chromium.launch();
    const p = await browser.newPage({viewport:{width:390,height:844}});
    const errors = [];
    p.on('pageerror',error=>errors.push(error.message));
    t.after(async()=>{ await browser.close(); assert.deepEqual(errors,[]); });
    p.setDefaultTimeout(12000);
    await p.goto(base);
    async function download(selector) {
        const [file] = await Promise.all([p.waitForEvent('download'),p.click(selector)]);
        return readFile(await file.path(),'utf8');
    }
    for (const path of ['','drawing.html']) {
        if (path) await p.goto(base + path);
        const code = 'print("木陰")\\n'.replace('\\n','\n');
        await p.locator('.CodeMirror').first().evaluate((el,value)=>el.CodeMirror.setValue(value),code);
        assert.equal(await download('#code-download'),code);
    }
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0);
});
