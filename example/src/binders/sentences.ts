import { parseHtml } from '@harperfast/donut-cache';

const MARK = '\u0002';

// A withheld value goes with its sentence, so no sentence is left with a gap: the slot's inner HTML without the
// sentence holding the element the selector finds. Only for a line of text with inline markup.
export function withoutSentenceOf(innerHtml: string, selector: string): string {
	const root = parseHtml(innerHtml);
	const target = root.querySelector(selector);
	if (!target) return innerHtml;
	target.replaceWith(MARK);
	return root
		.toString()
		.split(/(?<=[.!?])\s+/)
		.filter((sentence) => !sentence.includes(MARK))
		.join(' ');
}
