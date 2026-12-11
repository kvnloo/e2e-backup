import { randomUUID } from 'node:crypto';
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { launch, secrets } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';

test('delivers a message to the recipient', { session: 'sender' }, async ({ context, screen }) => {
  const message = `Hello ${randomUUID()}`;
  await using recipient = await launch(web(), {
    app: { url: context.baseUrl },
    secrets: { RECIPIENT_PASSWORD: process.env.RECIPIENT_PASSWORD ?? '' },
  });
  await recipient.screen.navigate('/login');
  await recipient.screen.getByLabel('Email').fill('recipient@example.test');
  await recipient.screen.getByLabel('Password').fill(secrets.get('RECIPIENT_PASSWORD'));
  await recipient.screen.getByRole('button', 'Sign in').tap();
  await recipient.screen.getByRole('heading', 'Chat').waitFor();
  await screen.navigate('/chat');

  await screen.getByLabel('Message').fill(message);
  await screen.getByRole('button', 'Send').tap();

  await expect(recipient.screen.getByText(message, { exact: true })).toBeVisible();
});
