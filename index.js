#!/usr/bin/env node
/**
 * OpenPAVE Skills Bridge
 *
 * Import and manage SKILL.md-based agent skills from GitHub repositories.
 * Bridges the npx-skills / .agents/skills ecosystem with PAVE.
 *
 * Storage: ~/.pave/agent-skills/<owner>--<repo>/<skillName>/SKILL.md
 *
 * Commands:
 *   skills add <owner/repo>         - Clone & import SKILL.md files from a GitHub repo
 *   skills remove <name>            - Remove an installed agent skill
 *   skills list                     - List all installed agent skills
 *   skills info <name>              - Show details of an installed agent skill
 *   skills context [--skill <name>] - Output all active skill instructions
 */

var fs = require('fs');
var path = require('path');

var args = process.argv.slice(2);

// ===================================================================
// IPC / System helpers (sandbox compatible)
// ===================================================================

function execCommand(cmd) {
  if (typeof __ipc__ === 'function') {
    var safeCmd = 'unset NODE_OPTIONS; ' + cmd;
    var result = __ipc__('system.exec', safeCmd);
    if (result.err) throw new Error(result.err);
    return { stdout: result.stdout || '', stderr: result.stderr || '', exitCode: result.exitCode || 0 };
  }
  try {
    var cp = require('child_process');
    var out = cp.execSync(cmd, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    return { stdout: out, stderr: '', exitCode: 0 };
  } catch (e) {
    return { stdout: e.stdout || '', stderr: e.stderr || '', exitCode: e.status || 1 };
  }
}

function exec(cmd) { return execCommand(cmd).stdout; }

function httpGet(urlStr) {
  // Use curl (works both inside and outside sandbox via system.exec)
  var r = execCommand('curl -sL -H "Accept: application/vnd.github.v3+json" ' + shellEscape(urlStr));
  if (r.exitCode !== 0) throw new Error('HTTP GET failed: ' + r.stderr);
  return r.stdout;
}

function shellEscape(s) {
  if (!s) return "''";
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ===================================================================
// Paths
// ===================================================================

var HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
var SKILLS_DIR = path.join(HOME, '.pave', 'agent-skills');
var MANIFEST_FILE = path.join(SKILLS_DIR, 'manifest.json');

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    // Fallback: use system mkdir -p
    try { execCommand('mkdir -p ' + shellEscape(dir)); } catch (e2) {}
  }
}

// ===================================================================
// Manifest (tracks installed repos + metadata)
// ===================================================================

function loadManifest() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
  } catch (e) {
    return { version: 1, repos: {} };
  }
}

function saveManifest(manifest) {
  ensureDir(SKILLS_DIR);
  fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest, null, 2));
}

// ===================================================================
// SKILL.md Parser
// ===================================================================

function parseSkillMd(content) {
  var meta = {};
  var body = content;

  // Parse YAML frontmatter
  var fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);
  if (fmMatch) {
    var fmLines = fmMatch[1].split('\n');
    for (var i = 0; i < fmLines.length; i++) {
      var line = fmLines[i];
      var colonIdx = line.indexOf(':');
      if (colonIdx > 0) {
        var key = line.substring(0, colonIdx).trim();
        var val = line.substring(colonIdx + 1).trim();
        meta[key] = val;
      }
    }
    body = fmMatch[2];
  }

  return { meta: meta, body: body };
}

// ===================================================================
// GitHub API helpers
// ===================================================================

/**
 * Get repo tree from GitHub API to find all SKILL.md files
 */
function getRepoTree(owner, repo, branch) {
  branch = branch || 'main';
  var url = 'https://api.github.com/repos/' + owner + '/' + repo + '/git/trees/' + branch + '?recursive=1';
  var raw = httpGet(url);
  var data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    // Try 'master' branch if 'main' fails
    if (branch === 'main') {
      url = 'https://api.github.com/repos/' + owner + '/' + repo + '/git/trees/master?recursive=1';
      raw = httpGet(url);
      data = JSON.parse(raw);
      branch = 'master';
    } else {
      throw new Error('Failed to parse GitHub API response');
    }
  }

  if (!data.tree) {
    throw new Error('Could not read repository tree. Check the repo name and ensure it is public.');
  }

  // Find all SKILL.md files
  var skillFiles = [];
  for (var i = 0; i < data.tree.length; i++) {
    var node = data.tree[i];
    if (node.type === 'blob' && node.path.match(/SKILL\.md$/i)) {
      skillFiles.push(node.path);
    }
  }

  return { branch: branch, skillFiles: skillFiles, tree: data.tree };
}

/**
 * Download a raw file from GitHub
 */
function getRawFile(owner, repo, branch, filePath) {
  var url = 'https://raw.githubusercontent.com/' + owner + '/' + repo + '/' + branch + '/' + filePath;
  return httpGet(url);
}

/**
 * Find reference/companion files near a SKILL.md
 */
function findCompanionFiles(tree, skillDir) {
  var companions = [];
  for (var i = 0; i < tree.length; i++) {
    var node = tree[i];
    if (node.type !== 'blob') continue;
    // Files in same directory or subdirectories of the skill
    if (node.path.indexOf(skillDir) === 0 && !node.path.match(/SKILL\.md$/i)) {
      // Only include markdown and text files
      if (node.path.match(/\.(md|txt|yaml|yml|json)$/i)) {
        companions.push(node.path);
      }
    }
  }
  return companions;
}

// ===================================================================
// Commands
// ===================================================================

function cmdAdd(repoArg, options) {
  if (!repoArg || repoArg.indexOf('/') === -1) {
    console.log('Usage: skills add <owner/repo> [--branch <branch>]');
    console.log('Example: skills add pbakaus/impeccable');
    process.exit(1);
  }

  var parts = repoArg.split('/');
  var owner = parts[0];
  var repo = parts[1];
  var branch = options.branch || null;
  var repoKey = owner + '/' + repo;

  console.log('Fetching repository: ' + repoKey + '...');

  // Get tree and find SKILL.md files
  var treeResult;
  try {
    treeResult = getRepoTree(owner, repo, branch || 'main');
  } catch (e) {
    console.error('Error: ' + e.message);
    process.exit(1);
  }

  branch = treeResult.branch;
  var skillFiles = treeResult.skillFiles;

  if (skillFiles.length === 0) {
    console.error('No SKILL.md files found in ' + repoKey);
    process.exit(1);
  }

  // Deduplicate: prefer .claude/ or .cursor/ paths over source/ paths
  // Group by skill name (directory name) and pick the best path
  var skillsByName = {};
  for (var i = 0; i < skillFiles.length; i++) {
    var sf = skillFiles[i];
    var sDir = path.dirname(sf);
    var sName = path.basename(sDir);
    if (sDir === '.') sName = repo;

    if (!skillsByName[sName]) {
      skillsByName[sName] = sf;
    } else {
      // Prefer .claude/ .cursor/ .agents/ paths (standard agent skill locations)
      var isStandard = sf.match(/^\.(claude|cursor|agents)\//);
      var existingIsStandard = skillsByName[sName].match(/^\.(claude|cursor|agents)\//);
      if (isStandard && !existingIsStandard) {
        skillsByName[sName] = sf;
      }
      // Otherwise keep the first one found
    }
  }

  // Rebuild deduplicated list
  skillFiles = [];
  var nameKeys = Object.keys(skillsByName);
  for (var i = 0; i < nameKeys.length; i++) {
    skillFiles.push(skillsByName[nameKeys[i]]);
  }

  console.log('Found ' + skillFiles.length + ' skill(s):');

  var repoDir = path.join(SKILLS_DIR, owner + '--' + repo);
  ensureDir(repoDir);

  var installedSkills = [];

  for (var i = 0; i < skillFiles.length; i++) {
    var skillPath = skillFiles[i];
    var skillDir = path.dirname(skillPath);
    var skillName = path.basename(skillDir);

    // Handle root-level SKILL.md
    if (skillDir === '.') {
      skillName = repo;
    }

    console.log('  - ' + skillName + ' (' + skillPath + ')');

    // Download SKILL.md
    var content = getRawFile(owner, repo, branch, skillPath);
    var parsed = parseSkillMd(content);

    // Use name from frontmatter if available
    if (parsed.meta.name) {
      skillName = parsed.meta.name;
    }

    // Create skill directory
    var localSkillDir = path.join(repoDir, skillName);
    ensureDir(localSkillDir);

    // Save SKILL.md
    fs.writeFileSync(path.join(localSkillDir, 'SKILL.md'), content);

    // Download companion/reference files
    var companions = findCompanionFiles(treeResult.tree, skillDir + '/');
    if (companions.length > 0) {
      console.log('    + ' + companions.length + ' reference file(s)');
      for (var j = 0; j < companions.length; j++) {
        var compPath = companions[j];
        var relPath = compPath.substring(skillDir.length + 1);
        var localCompPath = path.join(localSkillDir, relPath);
        ensureDir(path.dirname(localCompPath));
        var compContent = getRawFile(owner, repo, branch, compPath);
        fs.writeFileSync(localCompPath, compContent);
      }
    }

    installedSkills.push({
      name: skillName,
      path: skillPath,
      description: parsed.meta.description || '',
      license: parsed.meta.license || '',
      companions: companions.length
    });
  }

  // Update manifest
  var manifest = loadManifest();
  manifest.repos[repoKey] = {
    owner: owner,
    repo: repo,
    branch: branch,
    installedAt: new Date().toISOString(),
    skills: installedSkills
  };
  saveManifest(manifest);

  console.log('\nInstalled ' + installedSkills.length + ' skill(s) from ' + repoKey);

  if (options.json) {
    console.log(JSON.stringify({ success: true, repo: repoKey, skills: installedSkills }, null, 2));
  }
}

function cmdRemove(nameArg, options) {
  if (!nameArg) {
    console.log('Usage: skills remove <owner/repo | skillName>');
    process.exit(1);
  }

  var manifest = loadManifest();

  // If it looks like owner/repo, remove entire repo
  if (nameArg.indexOf('/') !== -1) {
    if (!manifest.repos[nameArg]) {
      console.error('Not installed: ' + nameArg);
      process.exit(1);
    }

    var parts = nameArg.split('/');
    var dirName = parts[0] + '--' + parts[1];
    var dirPath = path.join(SKILLS_DIR, dirName);

    // Remove directory
    try {
      execCommand('rm -rf ' + shellEscape(dirPath));
    } catch (e) {}

    delete manifest.repos[nameArg];
    saveManifest(manifest);
    console.log('Removed: ' + nameArg);
    return;
  }

  // Otherwise search for skill by name across all repos
  var found = false;
  var repoKeys = Object.keys(manifest.repos);
  for (var i = 0; i < repoKeys.length; i++) {
    var repoKey = repoKeys[i];
    var repoData = manifest.repos[repoKey];
    for (var j = 0; j < repoData.skills.length; j++) {
      if (repoData.skills[j].name === nameArg) {
        var parts2 = repoKey.split('/');
        var skillDir = path.join(SKILLS_DIR, parts2[0] + '--' + parts2[1], nameArg);
        try {
          execCommand('rm -rf ' + shellEscape(skillDir));
        } catch (e) {}
        repoData.skills.splice(j, 1);
        if (repoData.skills.length === 0) {
          delete manifest.repos[repoKey];
          var repoDir = path.join(SKILLS_DIR, parts2[0] + '--' + parts2[1]);
          try { execCommand('rm -rf ' + shellEscape(repoDir)); } catch (e) {}
        }
        saveManifest(manifest);
        console.log('Removed skill: ' + nameArg + ' (from ' + repoKey + ')');
        found = true;
        break;
      }
    }
    if (found) break;
  }

  if (!found) {
    console.error('Skill not found: ' + nameArg);
    process.exit(1);
  }
}

function cmdList(options) {
  var manifest = loadManifest();
  var repoKeys = Object.keys(manifest.repos);

  if (repoKeys.length === 0) {
    console.log('No agent skills installed.');
    console.log('Use: skills add <owner/repo> to install skills from GitHub');
    return;
  }

  if (options.json) {
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }

  console.log('Installed Agent Skills');
  console.log('======================\n');

  for (var i = 0; i < repoKeys.length; i++) {
    var repoKey = repoKeys[i];
    var repoData = manifest.repos[repoKey];
    console.log('Repository: ' + repoKey + ' (branch: ' + repoData.branch + ')');
    console.log('Installed: ' + repoData.installedAt);

    for (var j = 0; j < repoData.skills.length; j++) {
      var skill = repoData.skills[j];
      var line = '  - ' + skill.name;
      if (skill.description) line += ': ' + skill.description;
      if (skill.companions > 0) line += ' [+' + skill.companions + ' ref files]';
      console.log(line);
    }
    console.log('');
  }
}

function cmdInfo(nameArg, options) {
  if (!nameArg) {
    console.log('Usage: skills info <skillName>');
    process.exit(1);
  }

  var manifest = loadManifest();
  var repoKeys = Object.keys(manifest.repos);

  for (var i = 0; i < repoKeys.length; i++) {
    var repoKey = repoKeys[i];
    var repoData = manifest.repos[repoKey];
    for (var j = 0; j < repoData.skills.length; j++) {
      var skill = repoData.skills[j];
      if (skill.name === nameArg) {
        var parts = repoKey.split('/');
        var skillDir = path.join(SKILLS_DIR, parts[0] + '--' + parts[1], nameArg);
        var skillMdPath = path.join(skillDir, 'SKILL.md');

        if (options.json) {
          var content = '';
          try { content = fs.readFileSync(skillMdPath, 'utf8'); } catch (e) {}
          var parsed = parseSkillMd(content);
          console.log(JSON.stringify({
            name: skill.name,
            repo: repoKey,
            description: skill.description,
            license: skill.license,
            companions: skill.companions,
            meta: parsed.meta,
            localPath: skillDir
          }, null, 2));
          return;
        }

        console.log('Skill: ' + skill.name);
        console.log('Repository: ' + repoKey);
        console.log('Description: ' + (skill.description || 'N/A'));
        console.log('License: ' + (skill.license || 'N/A'));
        console.log('Reference files: ' + skill.companions);
        console.log('Local path: ' + skillDir);

        // List files
        console.log('\nFiles:');
        try {
          var files = listFilesRecursive(skillDir, skillDir);
          for (var k = 0; k < files.length; k++) {
            console.log('  ' + files[k]);
          }
        } catch (e) {
          console.log('  (could not list files)');
        }

        // Show first few lines of SKILL.md
        console.log('\nPreview:');
        try {
          var content = fs.readFileSync(skillMdPath, 'utf8');
          var lines = content.split('\n').slice(0, 15);
          for (var l = 0; l < lines.length; l++) {
            console.log('  ' + lines[l]);
          }
          if (content.split('\n').length > 15) {
            console.log('  ...');
          }
        } catch (e) {
          console.log('  (SKILL.md not found)');
        }
        return;
      }
    }
  }

  console.error('Skill not found: ' + nameArg);
  process.exit(1);
}

function cmdContext(options) {
  var manifest = loadManifest();
  var repoKeys = Object.keys(manifest.repos);
  var targetSkill = options.skill || null;

  if (repoKeys.length === 0) {
    if (options.json) {
      console.log(JSON.stringify({ skills: [], context: '' }));
    } else {
      console.log('No agent skills installed.');
    }
    return;
  }

  var allContext = [];
  var skillList = [];

  for (var i = 0; i < repoKeys.length; i++) {
    var repoKey = repoKeys[i];
    var repoData = manifest.repos[repoKey];
    var parts = repoKey.split('/');

    for (var j = 0; j < repoData.skills.length; j++) {
      var skill = repoData.skills[j];

      if (targetSkill && skill.name !== targetSkill) continue;

      var skillDir = path.join(SKILLS_DIR, parts[0] + '--' + parts[1], skill.name);
      var skillMdPath = path.join(skillDir, 'SKILL.md');

      try {
        var content = fs.readFileSync(skillMdPath, 'utf8');
        var parsed = parseSkillMd(content);

        // Build context block with the skill instructions
        var contextBlock = '## Agent Skill: ' + skill.name;
        if (skill.description) contextBlock += '\n> ' + skill.description;
        if (repoKey) contextBlock += '\n> Source: ' + repoKey;
        contextBlock += '\n\n' + parsed.body;

        // Include reference files
        try {
          var refFiles = listFilesRecursive(skillDir, skillDir);
          for (var k = 0; k < refFiles.length; k++) {
            if (refFiles[k] === 'SKILL.md') continue;
            var refPath = path.join(skillDir, refFiles[k]);
            var refContent = fs.readFileSync(refPath, 'utf8');
            contextBlock += '\n\n### Reference: ' + refFiles[k] + '\n\n' + refContent;
          }
        } catch (e) {}

        allContext.push(contextBlock);
        skillList.push(skill.name);
      } catch (e) {
        // Skip skills with missing files
      }
    }
  }

  if (options.json) {
    console.log(JSON.stringify({
      skills: skillList,
      context: allContext.join('\n\n---\n\n')
    }, null, 2));
  } else {
    console.log(allContext.join('\n\n---\n\n'));
  }
}

// ===================================================================
// Helpers
// ===================================================================

function listFilesRecursive(dir, baseDir) {
  var results = [];
  try {
    var entries = fs.readdirSync(dir);
    for (var i = 0; i < entries.length; i++) {
      var fullPath = path.join(dir, entries[i]);
      var relPath = path.relative(baseDir, fullPath);
      try {
        var stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          var sub = listFilesRecursive(fullPath, baseDir);
          for (var j = 0; j < sub.length; j++) {
            results.push(sub[j]);
          }
        } else {
          results.push(relPath);
        }
      } catch (e) {}
    }
  } catch (e) {}
  return results;
}

// ===================================================================
// Argument parsing
// ===================================================================

function parseOptions(args, startIdx) {
  var opts = {};
  var positional = [];
  for (var i = startIdx; i < args.length; i++) {
    if (args[i] === '--json') {
      opts.json = true;
    } else if (args[i] === '--summary') {
      opts.summary = true;
    } else if (args[i] === '--branch' && i + 1 < args.length) {
      opts.branch = args[++i];
    } else if (args[i] === '--skill' && i + 1 < args.length) {
      opts.skill = args[++i];
    } else if (args[i].charAt(0) !== '-') {
      positional.push(args[i]);
    }
  }
  opts._positional = positional;
  return opts;
}

// ===================================================================
// Main
// ===================================================================

var command = args[0];
var opts = parseOptions(args, 1);
var firstArg = opts._positional[0] || null;

switch (command) {
  case 'add':
    cmdAdd(firstArg, opts);
    break;
  case 'remove':
  case 'rm':
    cmdRemove(firstArg, opts);
    break;
  case 'list':
  case 'ls':
    cmdList(opts);
    break;
  case 'info':
    cmdInfo(firstArg, opts);
    break;
  case 'context':
  case 'ctx':
    cmdContext(opts);
    break;
  default:
    console.log('OpenPAVE Skills Bridge v1.0.0');
    console.log('Import and manage SKILL.md-based agent skills from GitHub\n');
    console.log('Commands:');
    console.log('  add <owner/repo>     Add skills from a GitHub repository');
    console.log('  remove <name>        Remove an installed skill or repo');
    console.log('  list                 List all installed agent skills');
    console.log('  info <name>          Show details of a skill');
    console.log('  context              Output all skill instructions for PAVE context\n');
    console.log('Examples:');
    console.log('  skills add pbakaus/impeccable');
    console.log('  skills add pbakaus/impeccable --branch main');
    console.log('  skills list');
    console.log('  skills info frontend-design');
    console.log('  skills context --skill frontend-design');
    console.log('  skills remove pbakaus/impeccable');
    break;
}
