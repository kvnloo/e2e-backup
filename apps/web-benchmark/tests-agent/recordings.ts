/**
 * Keep a new scenario skipped until it passes a keyed `test:agent` run.
 * Commit its `agent.act` recordings with the test. The strict pass fails
 * on a missing recording.
 */
export const UNRECORDED =
  'not run with a model yet: remove this skip, pass it in a keyed test:agent run, and commit the recordings of its act steps, if it has any';

/**
 * CI runs tests with this tag in a separate pass with the model. Tag every
 * `agent.assert` judgment, which always calls the model, and any `agent.act`
 * that can't replay in full, such as one that types a value read from the page.
 */
export const LIVE = 'live';
