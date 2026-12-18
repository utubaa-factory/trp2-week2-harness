// npm run gh:check: confirms the GitHub App setup before any real run. Creates nothing and
// prints no secret. Exit 0 = ready, 1 = a problem to fix, 2 = not configured.
import { createGitHubApp, githubConfigFrom } from './app.js';

const cfg = githubConfigFrom(process.env);
if (!cfg) {
  console.error('GitHub App not configured: set GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_ORG and GITHUB_APP_PRIVATE_KEY_PATH.');
  process.exit(2);
}

const gh = createGitHubApp(cfg);
try {
  const problems = await gh.checkSetup();
  const bot = await gh.botIdentity();
  console.log(`App ${cfg.appId}, installation ${cfg.installationId}, organization ${cfg.org}`);
  console.log(`Commits will be authored as ${bot.name} <${bot.email}>`);
  if (problems.length) {
    console.error('Not ready:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log('Ready: token minted, organization reachable, permissions and repository access correct.');
} catch (err) {
  console.error(`Check failed: ${(err as Error).message}`);
  process.exit(1);
}
