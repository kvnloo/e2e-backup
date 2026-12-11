import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('hover reveals the card menu action', async ({ screen }) => {
  await screen.navigate('/board');

  await screen.getByText('Card actions', { exact: true }).hover();
  await screen.getByRole('button', 'Archive card').tap();

  await expect(screen.getByLabel('Board state')).toHaveText('Design review is archived');
});

test('setInputFiles resolves paths from the project root', async ({ screen }) => {
  await screen.navigate('/board');

  await screen.getByLabel('Attachment').setInputFiles('fixtures/attachment.txt');

  await expect(screen.getByLabel('Attachment state')).toHaveText('attachment.txt');
});

test('dragging the card marks it done', async ({ screen }) => {
  await screen.navigate('/board');

  await screen.getByText('Design review', { exact: true }).dragTo(screen.getByLabel('Done column'));

  await expect(screen.getByLabel('Board state')).toHaveText('Design review is done');
});

test('dragging a card the app sorts by pointer moves it', async ({ screen }) => {
  await screen.navigate('/board');

  await screen.getByRole('link', 'Sprint retro').dragTo(screen.getByLabel('Done column'));

  await expect(screen.getByLabel('Sorted state')).toHaveText('Sprint retro is done');
});
