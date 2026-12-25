import { gettingStarted } from './getting-started.mjs';
import { workbench } from './workbench.mjs';
import { examples } from './examples.mjs';

export const chapters = [
  { id: 'start', title: '快速上手', articles: gettingStarted },
  { id: 'features', title: '功能指南', articles: workbench },
  { id: 'examples', title: 'Agent 实战', articles: examples },
];

export const lessons = chapters.flatMap(chapter => chapter.articles.map((article, index) => ({
  ...article, chapter: chapter.id, category: chapter.title, number: String(index + 1).padStart(2, '0'),
})));

export function searchLessons(query) {
  const words = query.toLowerCase().trim().split(/\s+/);
  return lessons.filter(article => {
    const text = [article.category, article.title, article.summary, article.prompt, article.tip, article.code,
      ...article.steps.flatMap(step => [step.title, step.text])].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
}
