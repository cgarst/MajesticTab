import test from 'node:test';
import assert from 'node:assert/strict';
import { creditScore } from '../src/utils/scoreTextFit.js';

const text = (s) => ({ textContent: s, dataset: {}, append(t) { this.textContent += t; } });
const score = (...texts) => ({ querySelectorAll: () => texts });

test('appends to the last line once, whatever the renderer calls itself', () => {
    const credit = text('rendered by someTab');
    const root = score(text('Title'), credit);
    creditScore(root);
    creditScore(root);
    assert.equal(credit.textContent, 'rendered by someTab in MajesticTab');
});

test('leaves a score whose last line is something else', () => {
    const lyric = text('la la');
    creditScore(score(text('rendered by alphaTab'), lyric));
    creditScore(score());
    assert.equal(lyric.textContent, 'la la');
});
