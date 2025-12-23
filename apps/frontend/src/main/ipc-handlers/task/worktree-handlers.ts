import { ipcMain, BrowserWindow } from 'electron';
import { IPC_CHANNELS, AUTO_BUILD_PATHS } from '../../../shared/constants';
import type { IPCResult, WorktreeStatus, WorktreeDiff, WorktreeDiffFile, WorktreeMergeResult, WorktreeDiscardResult, WorktreeListResult, WorktreeListItem, OrbStackService, DockerRuntimeInfo } from '../../../shared/types';
import path from 'path';
import { existsSync, readdirSync, statSync, readFileSync } from 'fs';
import { execSync, spawn, spawnSync } from 'child_process';
import { projectStore } from '../../project-store';
import { PythonEnvManager } from '../../python-env-manager';
import { getEffectiveSourcePath } from '../../auto-claude-updater';
import { getProfileEnv } from '../../rate-limit-detector';
import { findTaskAndProject } from './shared';
import { findPythonCommand, parsePythonCommand } from '../../python-detector';

/**
 * Find a docker-compose file in the given directory
 * Checks multiple common variants
 */
function findComposeFile(projectDir: string): string | null {
  const candidates = [
    'docker-compose.yml',
    'docker-compose.yaml',
    'compose.yml',
    'compose.yaml',
    'docker-compose.dev.yml'
  ];

  for (const candidate of candidates) {
    const composePath = path.join(projectDir, candidate);
    if (existsSync(composePath)) {
      return composePath;
    }
  }
  return null;
}

/**
 * Parse service names from a docker-compose file
 * Uses simple regex parsing to extract service names under the 'services:' key
 */
interface ComposeService {
  name: string;
  port?: number;           // Host port (for localhost URLs)
  containerPort?: number;  // Container port (for .orb.local URLs)
}

function parseComposeServices(composePath: string): ComposeService[] {
  try {
    const content = readFileSync(composePath, 'utf-8');
    const services: ComposeService[] = [];

    // Find the services section and extract service names with ports
    const lines = content.split('\n');
    let inServicesSection = false;
    let servicesIndent = -1;
    let currentService: string | null = null;
    let inPortsSection = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Check if we're entering the services section
      if (line.match(/^services:\s*$/)) {
        inServicesSection = true;
        continue;
      }

      // If we're not in services section, skip
      if (!inServicesSection) continue;

      // Check if line is a top-level key (ends with :) - a service definition
      const serviceMatch = line.match(/^(\s+)([a-zA-Z0-9_-]+):\s*(?:#.*)?$/);
      if (serviceMatch) {
        const indent = serviceMatch[1].length;
        const serviceName = serviceMatch[2];

        // First service sets the expected indent level
        if (servicesIndent === -1) {
          servicesIndent = indent;
        }

        // If this is at the service indent level, it's a service name
        if (indent === servicesIndent) {
          currentService = serviceName;
          services.push({ name: serviceName });
          inPortsSection = false;
        } else if (currentService && serviceName === 'ports') {
          // We found a ports section for the current service
          inPortsSection = true;
        }
      }

      // Extract port from ports section
      if (inPortsSection && currentService) {
        // Match port mapping like "5001:5000" or - "5001:5000"
        // Format: "hostPort:containerPort"
        const portMatch = line.match(/^\s*-\s*["']?(\d+):(\d+)["']?\s*$/);
        if (portMatch) {
          const hostPort = parseInt(portMatch[1], 10);
          const containerPort = parseInt(portMatch[2], 10);
          const serviceIndex = services.findIndex(s => s.name === currentService);
          if (serviceIndex !== -1) {
            services[serviceIndex].port = hostPort;
            services[serviceIndex].containerPort = containerPort;
          }
          inPortsSection = false; // Only take first port
        }
      }

      // Check if we're exiting the services section (another top-level key)
      if (inServicesSection && servicesIndent !== -1) {
        const topLevelMatch = line.match(/^[a-zA-Z0-9_-]+:\s*$/);
        if (topLevelMatch) {
          break; // Exit services section
        }
      }
    }

    return services;
  } catch (e) {
    console.warn('[parseComposeServices] Failed to parse docker-compose file:', e);
    return [];
  }
}

/**
 * Generate a URL-safe slug from a project name
 * Converts to lowercase and replaces non-alphanumeric chars with hyphens
 */
function generateProjectSlug(projectPath: string): string {
  const projectName = path.basename(projectPath);
  return projectName.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

/**
 * Build an OrbStack URL for a service
 */
function buildOrbStackUrl(service: string, projectSlug: string, containerPort?: number): string {
  const baseUrl = `http://${service}.${projectSlug}.orb.local`;
  // Only add port if it's not 80 (default HTTP port)
  if (containerPort && containerPort !== 80) {
    return `${baseUrl}:${containerPort}`;
  }
  return baseUrl;
}

/**
 * Detect which Docker runtime is available (OrbStack or Docker Desktop)
 * OrbStack is preferred when available
 */
function detectDockerRuntime(): DockerRuntimeInfo {
  let hasOrb = false;
  let hasDocker = false;

  // Check for OrbStack (macOS only)
  if (process.platform === 'darwin') {
    hasOrb = existsSync('/opt/homebrew/bin/orb') || existsSync('/usr/local/bin/orb');
  }

  // Check for Docker
  if (process.platform === 'win32') {
    hasDocker = existsSync('C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe');
  } else {
    hasDocker = existsSync('/usr/local/bin/docker') || existsSync('/opt/homebrew/bin/docker') || existsSync('/usr/bin/docker');
  }

  return {
    hasOrb,
    hasDocker,
    runtime: hasOrb ? 'orb' : hasDocker ? 'docker' : 'none'
  };
}

/**
 * Get the status of a docker compose service
 * Returns: running, stopped, starting, or unknown
 */
function getServiceStatus(
  worktreePath: string,
  serviceName: string,
  runtime: 'orb' | 'docker'
): 'running' | 'stopped' | 'starting' | 'unknown' {
  try {
    // Use docker compose ps to check service status
    // Use child_process.spawnSync to handle stderr without throwing
    const { spawnSync } = require('child_process');
    const result = spawnSync(
      'docker',
      ['compose', 'ps', '--format', 'json'],
      {
        cwd: worktreePath,
        encoding: 'utf-8'
      }
    );

    // Check if command failed (not just warnings in stderr)
    if (result.error) {
      console.warn('[getServiceStatus] Failed to execute docker compose:', result.error);
      return 'unknown';
    }

    const output = result.stdout.trim();
    if (!output) {
      return 'stopped';
    }

    // Parse JSON output - docker compose returns one JSON object per line
    const lines = output.split('\n').filter((line: string) => line.trim());
    if (lines.length === 0) {
      return 'stopped';
    }

    // Parse each line and find our service
    for (const line of lines) {
      try {
        const service = JSON.parse(line);
        // Match by Service field (e.g., "backend", "frontend")
        if (service.Service === serviceName) {
          // Map docker compose states to our states
          const state = service.State?.toLowerCase();
          if (state === 'running') return 'running';
          if (state === 'exited' || state === 'stopped') return 'stopped';
          if (state === 'starting' || state === 'created') return 'starting';
          return 'unknown';
        }
      } catch {
        // Skip invalid JSON lines
        continue;
      }
    }

    // Service not found in running containers = stopped
    return 'stopped';
  } catch (error) {
    console.warn('[getServiceStatus] Failed to get status:', error);
    return 'unknown';
  }
}

/**
 * Read the stored base branch from task_metadata.json
 * This is the branch the task was created from (set by user during task creation)
 */
function getTaskBaseBranch(specDir: string): string | undefined {
  try {
    const metadataPath = path.join(specDir, 'task_metadata.json');
    if (existsSync(metadataPath)) {
      const metadata = JSON.parse(readFileSync(metadataPath, 'utf-8'));
      // Return baseBranch if explicitly set (not the __project_default__ marker)
      if (metadata.baseBranch && metadata.baseBranch !== '__project_default__') {
        return metadata.baseBranch;
      }
    }
  } catch (e) {
    console.warn('[getTaskBaseBranch] Failed to read task metadata:', e);
  }
  return undefined;
}

/**
 * Register worktree management handlers
 */
export function registerWorktreeHandlers(
  pythonEnvManager: PythonEnvManager,
  getMainWindow: () => BrowserWindow | null
): void {
  /**
   * Get the worktree status for a task
   * Per-spec architecture: Each spec has its own worktree at .worktrees/{spec-name}/
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_STATUS,
    async (_, taskId: string): Promise<IPCResult<WorktreeStatus>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        // Per-spec worktree path: .worktrees/{spec-name}/
        const worktreePath = path.join(project.path, '.worktrees', task.specId);

        if (!existsSync(worktreePath)) {
          return {
            success: true,
            data: { exists: false }
          };
        }

        // Get branch info from git
        try {
          // Get current branch in worktree
          const branch = execSync('git rev-parse --abbrev-ref HEAD', {
            cwd: worktreePath,
            encoding: 'utf-8'
          }).trim();

          // Get base branch - the current branch in the main project (where changes will be merged)
          // This matches the Python merge logic which merges into the user's current branch
          let baseBranch = 'main';
          try {
            baseBranch = execSync('git rev-parse --abbrev-ref HEAD', {
              cwd: project.path,
              encoding: 'utf-8'
            }).trim();
          } catch {
            baseBranch = 'main';
          }

          // Get commit count (cross-platform - no shell syntax)
          let commitCount = 0;
          try {
            const countOutput = execSync(`git rev-list --count ${baseBranch}..HEAD`, {
              cwd: worktreePath,
              encoding: 'utf-8',
              stdio: ['pipe', 'pipe', 'pipe']
            }).trim();
            commitCount = parseInt(countOutput, 10) || 0;
          } catch {
            commitCount = 0;
          }

          // Get diff stats
          let filesChanged = 0;
          let additions = 0;
          let deletions = 0;

          let diffStat = '';
          try {
            diffStat = execSync(`git diff --stat ${baseBranch}...HEAD`, {
              cwd: worktreePath,
              encoding: 'utf-8',
              stdio: ['pipe', 'pipe', 'pipe']
            }).trim();

            // Parse the summary line (e.g., "3 files changed, 50 insertions(+), 10 deletions(-)")
            const summaryMatch = diffStat.match(/(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/);
            if (summaryMatch) {
              filesChanged = parseInt(summaryMatch[1], 10) || 0;
              additions = parseInt(summaryMatch[2], 10) || 0;
              deletions = parseInt(summaryMatch[3], 10) || 0;
            }
          } catch {
            // Ignore diff errors
          }

          return {
            success: true,
            data: {
              exists: true,
              worktreePath,
              branch,
              baseBranch,
              commitCount,
              filesChanged,
              additions,
              deletions
            }
          };
        } catch (gitError) {
          console.error('Git error getting worktree status:', gitError);
          return {
            success: true,
            data: { exists: true, worktreePath }
          };
        }
      } catch (error) {
        console.error('Failed to get worktree status:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to get worktree status'
        };
      }
    }
  );

  /**
   * Get the diff for a task's worktree
   * Per-spec architecture: Each spec has its own worktree at .worktrees/{spec-name}/
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_DIFF,
    async (_, taskId: string): Promise<IPCResult<WorktreeDiff>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        // Per-spec worktree path: .worktrees/{spec-name}/
        const worktreePath = path.join(project.path, '.worktrees', task.specId);

        if (!existsSync(worktreePath)) {
          return { success: false, error: 'No worktree found for this task' };
        }

        // Get base branch - the current branch in the main project (where changes will be merged)
        let baseBranch = 'main';
        try {
          baseBranch = execSync('git rev-parse --abbrev-ref HEAD', {
            cwd: project.path,
            encoding: 'utf-8'
          }).trim();
        } catch {
          baseBranch = 'main';
        }

        // Get the diff with file stats
        const files: WorktreeDiffFile[] = [];

        let numstat = '';
        let nameStatus = '';
        try {
          // Get numstat for additions/deletions per file (cross-platform)
          numstat = execSync(`git diff --numstat ${baseBranch}...HEAD`, {
            cwd: worktreePath,
            encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'pipe']
          }).trim();

          // Get name-status for file status (cross-platform)
          nameStatus = execSync(`git diff --name-status ${baseBranch}...HEAD`, {
            cwd: worktreePath,
            encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'pipe']
          }).trim();

          // Parse name-status to get file statuses
          const statusMap: Record<string, 'added' | 'modified' | 'deleted' | 'renamed'> = {};
          nameStatus.split('\n').filter(Boolean).forEach((line: string) => {
            const [status, ...pathParts] = line.split('\t');
            const filePath = pathParts.join('\t'); // Handle files with tabs in name
            switch (status[0]) {
              case 'A': statusMap[filePath] = 'added'; break;
              case 'M': statusMap[filePath] = 'modified'; break;
              case 'D': statusMap[filePath] = 'deleted'; break;
              case 'R': statusMap[pathParts[1] || filePath] = 'renamed'; break;
              default: statusMap[filePath] = 'modified';
            }
          });

          // Parse numstat for additions/deletions
          numstat.split('\n').filter(Boolean).forEach((line: string) => {
            const [adds, dels, filePath] = line.split('\t');
            files.push({
              path: filePath,
              status: statusMap[filePath] || 'modified',
              additions: parseInt(adds, 10) || 0,
              deletions: parseInt(dels, 10) || 0
            });
          });
        } catch (diffError) {
          console.error('Error getting diff:', diffError);
        }

        // Generate summary
        const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
        const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);
        const summary = `${files.length} files changed, ${totalAdditions} insertions(+), ${totalDeletions} deletions(-)`;

        return {
          success: true,
          data: { files, summary }
        };
      } catch (error) {
        console.error('Failed to get worktree diff:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to get worktree diff'
        };
      }
    }
  );

  /**
   * Merge the worktree changes into the main branch
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_MERGE,
    async (_, taskId: string, options?: { noCommit?: boolean }): Promise<IPCResult<WorktreeMergeResult>> => {
      // Always log merge operations for debugging
      const debug = (...args: unknown[]) => {
        console.warn('[MERGE DEBUG]', ...args);
      };

      try {
        console.warn('[MERGE] Handler called with taskId:', taskId, 'options:', options);
        debug('Starting merge for taskId:', taskId, 'options:', options);

        // Ensure Python environment is ready
        if (!pythonEnvManager.isEnvReady()) {
          const autoBuildSource = getEffectiveSourcePath();
          if (autoBuildSource) {
            const status = await pythonEnvManager.initialize(autoBuildSource);
            if (!status.ready) {
              return { success: false, error: `Python environment not ready: ${status.error || 'Unknown error'}` };
            }
          } else {
            return { success: false, error: 'Python environment not ready and Auto Claude source not found' };
          }
        }

        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          debug('Task or project not found');
          return { success: false, error: 'Task not found' };
        }

        debug('Found task:', task.specId, 'project:', project.path);

        // Use run.py --merge to handle the merge
        const sourcePath = getEffectiveSourcePath();
        if (!sourcePath) {
          return { success: false, error: 'Auto Claude source not found' };
        }

        const runScript = path.join(sourcePath, 'run.py');
        const specDir = path.join(project.path, project.autoBuildPath || '.auto-claude', 'specs', task.specId);

        if (!existsSync(specDir)) {
          debug('Spec directory not found:', specDir);
          return { success: false, error: 'Spec directory not found' };
        }

        // Check worktree exists before merge
        const worktreePath = path.join(project.path, '.worktrees', task.specId);
        debug('Worktree path:', worktreePath, 'exists:', existsSync(worktreePath));

        // Check if changes are already staged (for stage-only mode)
        if (options?.noCommit) {
          const stagedResult = spawnSync('git', ['diff', '--staged', '--name-only'], {
            cwd: project.path,
            encoding: 'utf-8'
          });

          if (stagedResult.status === 0 && stagedResult.stdout?.trim()) {
            const stagedFiles = stagedResult.stdout.trim().split('\n');
            debug('Changes already staged:', stagedFiles.length, 'files');
            // Return success - changes are already staged
            return {
              success: true,
              data: {
                success: true,
                merged: false,
                message: `Changes already staged (${stagedFiles.length} files). Review with git diff --staged.`,
                staged: true,
                alreadyStaged: true,
                projectPath: project.path
              }
            };
          }
        }

        // Get git status before merge
        try {
          const gitStatusBefore = execSync('git status --short', { cwd: project.path, encoding: 'utf-8' });
          debug('Git status BEFORE merge in main project:\n', gitStatusBefore || '(clean)');
          const gitBranch = execSync('git branch --show-current', { cwd: project.path, encoding: 'utf-8' }).trim();
          debug('Current branch:', gitBranch);
        } catch (e) {
          debug('Failed to get git status before:', e);
        }

        const args = [
          runScript,
          '--spec', task.specId,
          '--project-dir', project.path,
          '--merge'
        ];

        // Add --no-commit flag if requested (stage changes without committing)
        if (options?.noCommit) {
          args.push('--no-commit');
        }

        // Add --base-branch if task was created with a specific base branch
        const taskBaseBranch = getTaskBaseBranch(specDir);
        if (taskBaseBranch) {
          args.push('--base-branch', taskBaseBranch);
          debug('Using stored base branch:', taskBaseBranch);
        }

        const pythonPath = pythonEnvManager.getPythonPath() || findPythonCommand() || 'python';
        debug('Running command:', pythonPath, args.join(' '));
        debug('Working directory:', sourcePath);

        // Get profile environment with OAuth token for AI merge resolution
        const profileEnv = getProfileEnv();
        debug('Profile env for merge:', {
          hasOAuthToken: !!profileEnv.CLAUDE_CODE_OAUTH_TOKEN,
          hasConfigDir: !!profileEnv.CLAUDE_CONFIG_DIR
        });

        return new Promise((resolve) => {
          const MERGE_TIMEOUT_MS = 600000; // 10 minutes timeout for AI merge operations with many files
          let timeoutId: NodeJS.Timeout | null = null;
          let resolved = false;

          // Parse Python command to handle space-separated commands like "py -3"
          const [pythonCommand, pythonBaseArgs] = parsePythonCommand(pythonPath);
          const mergeProcess = spawn(pythonCommand, [...pythonBaseArgs, ...args], {
            cwd: sourcePath,
            env: {
              ...process.env,
              ...profileEnv, // Include active Claude profile OAuth token
              PYTHONUNBUFFERED: '1',
              PYTHONIOENCODING: 'utf-8',
              PYTHONUTF8: '1'
            },
            stdio: ['ignore', 'pipe', 'pipe'] // Don't connect stdin to avoid blocking
          });

          let stdout = '';
          let stderr = '';

          // Set up timeout to kill hung processes
          timeoutId = setTimeout(() => {
            if (!resolved) {
              debug('TIMEOUT: Merge process exceeded', MERGE_TIMEOUT_MS, 'ms, killing...');
              resolved = true;
              mergeProcess.kill('SIGTERM');
              // Give it a moment to clean up, then force kill
              setTimeout(() => {
                try {
                  mergeProcess.kill('SIGKILL');
                } catch {
                  // Process may already be dead
                }
              }, 5000);

              // Check if merge might have succeeded before the hang
              // Look for success indicators in the output
              const mayHaveSucceeded = stdout.includes('staged') ||
                                       stdout.includes('Successfully merged') ||
                                       stdout.includes('Changes from');

              if (mayHaveSucceeded) {
                debug('TIMEOUT: Process hung but merge may have succeeded based on output');
                const isStageOnly = options?.noCommit === true;
                resolve({
                  success: true,
                  data: {
                    success: true,
                    message: 'Changes staged (process timed out but merge appeared successful)',
                    staged: isStageOnly,
                    projectPath: isStageOnly ? project.path : undefined
                  }
                });
              } else {
                resolve({
                  success: false,
                  error: 'Merge process timed out. Check git status to see if merge completed.'
                });
              }
            }
          }, MERGE_TIMEOUT_MS);

          mergeProcess.stdout.on('data', (data: Buffer) => {
            const chunk = data.toString();
            stdout += chunk;
            debug('STDOUT:', chunk);
          });

          mergeProcess.stderr.on('data', (data: Buffer) => {
            const chunk = data.toString();
            stderr += chunk;
            debug('STDERR:', chunk);
          });

          // Handler for when process exits
          const handleProcessExit = (code: number | null, signal: string | null = null) => {
            if (resolved) return; // Prevent double-resolution
            resolved = true;
            if (timeoutId) clearTimeout(timeoutId);

            debug('Process exited with code:', code, 'signal:', signal);
            debug('Full stdout:', stdout);
            debug('Full stderr:', stderr);

            // Get git status after merge
            try {
              const gitStatusAfter = execSync('git status --short', { cwd: project.path, encoding: 'utf-8' });
              debug('Git status AFTER merge in main project:\n', gitStatusAfter || '(clean)');
              const gitDiffStaged = execSync('git diff --staged --stat', { cwd: project.path, encoding: 'utf-8' });
              debug('Staged changes:\n', gitDiffStaged || '(none)');
            } catch (e) {
              debug('Failed to get git status after:', e);
            }

            if (code === 0) {
              const isStageOnly = options?.noCommit === true;

              // Verify changes were actually staged when stage-only mode is requested
              // This prevents false positives when merge was already committed previously
              let hasActualStagedChanges = false;
              let mergeAlreadyCommitted = false;

              if (isStageOnly) {
                try {
                  const gitDiffStaged = execSync('git diff --staged --stat', { cwd: project.path, encoding: 'utf-8' });
                  hasActualStagedChanges = gitDiffStaged.trim().length > 0;
                  debug('Stage-only verification: hasActualStagedChanges:', hasActualStagedChanges);

                  if (!hasActualStagedChanges) {
                    // Check if worktree branch was already merged (merge commit exists)
                    const specBranch = `auto-claude/${task.specId}`;
                    try {
                      // Check if current branch contains all commits from spec branch
                      // git merge-base --is-ancestor returns exit code 0 if true, 1 if false
                      execSync(
                        `git merge-base --is-ancestor ${specBranch} HEAD`,
                        { cwd: project.path, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
                      );
                      // If we reach here, the command succeeded (exit code 0) - branch is merged
                      mergeAlreadyCommitted = true;
                      debug('Merge already committed check:', mergeAlreadyCommitted);
                    } catch {
                      // Exit code 1 means not merged, or branch may not exist
                      mergeAlreadyCommitted = false;
                      debug('Could not check merge status, assuming not merged');
                    }
                  }
                } catch (e) {
                  debug('Failed to verify staged changes:', e);
                }
              }

              // Determine actual status based on verification
              let newStatus: string;
              let planStatus: string;
              let message: string;
              let staged: boolean;

              if (isStageOnly && !hasActualStagedChanges && mergeAlreadyCommitted) {
                // Stage-only was requested but merge was already committed previously
                // Mark as done since changes are already in the branch
                newStatus = 'done';
                planStatus = 'completed';
                message = 'Changes were already merged and committed. Task marked as done.';
                staged = false;
                debug('Stage-only requested but merge already committed. Marking as done.');
              } else if (isStageOnly && !hasActualStagedChanges) {
                // Stage-only was requested but no changes to stage (and not committed)
                // This could mean nothing to merge or an error - keep in human_review for investigation
                newStatus = 'human_review';
                planStatus = 'review';
                message = 'No changes to stage. The worktree may have no differences from the current branch.';
                staged = false;
                debug('Stage-only requested but no changes to stage.');
              } else if (isStageOnly) {
                // Stage-only with actual staged changes - expected success case
                newStatus = 'human_review';
                planStatus = 'review';
                message = 'Changes staged in main project. Review with git status and commit when ready.';
                staged = true;
              } else {
                // Full merge (not stage-only)
                newStatus = 'done';
                planStatus = 'completed';
                message = 'Changes merged successfully';
                staged = false;
              }

              debug('Merge result. isStageOnly:', isStageOnly, 'newStatus:', newStatus, 'staged:', staged);

              // Read suggested commit message if staging succeeded
              let suggestedCommitMessage: string | undefined;
              if (staged) {
                const commitMsgPath = path.join(specDir, 'suggested_commit_message.txt');
                try {
                  if (existsSync(commitMsgPath)) {
                    const { readFileSync } = require('fs');
                    suggestedCommitMessage = readFileSync(commitMsgPath, 'utf-8').trim();
                    debug('Read suggested commit message:', suggestedCommitMessage?.substring(0, 100));
                  }
                } catch (e) {
                  debug('Failed to read suggested commit message:', e);
                }
              }

              // Persist the status change to implementation_plan.json
              const planPath = path.join(specDir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN);
              try {
                if (existsSync(planPath)) {
                  const { readFileSync, writeFileSync } = require('fs');
                  const planContent = readFileSync(planPath, 'utf-8');
                  const plan = JSON.parse(planContent);
                  plan.status = newStatus;
                  plan.planStatus = planStatus;
                  plan.updated_at = new Date().toISOString();
                  if (staged) {
                    plan.stagedAt = new Date().toISOString();
                    plan.stagedInMainProject = true;
                  }
                  writeFileSync(planPath, JSON.stringify(plan, null, 2));
                }
              } catch (persistError) {
                console.error('Failed to persist task status:', persistError);
              }

              const mainWindow = getMainWindow();
              if (mainWindow) {
                mainWindow.webContents.send(IPC_CHANNELS.TASK_STATUS_CHANGE, taskId, newStatus);
              }

              resolve({
                success: true,
                data: {
                  success: true,
                  message,
                  staged,
                  projectPath: staged ? project.path : undefined,
                  suggestedCommitMessage
                }
              });
            } else {
              // Check if there were conflicts
              const hasConflicts = stdout.includes('conflict') || stderr.includes('conflict');
              debug('Merge failed. hasConflicts:', hasConflicts);

              resolve({
                success: true,
                data: {
                  success: false,
                  message: hasConflicts ? 'Merge conflicts detected' : `Merge failed: ${stderr || stdout}`,
                  conflictFiles: hasConflicts ? [] : undefined
                }
              });
            }
          };

          mergeProcess.on('close', (code: number | null, signal: string | null) => {
            handleProcessExit(code, signal);
          });

          // Also listen to 'exit' event in case 'close' doesn't fire
          mergeProcess.on('exit', (code: number | null, signal: string | null) => {
            // Give close event a chance to fire first with complete output
            setTimeout(() => handleProcessExit(code, signal), 100);
          });

          mergeProcess.on('error', (err: Error) => {
            if (resolved) return;
            resolved = true;
            if (timeoutId) clearTimeout(timeoutId);
            console.error('[MERGE] Process spawn error:', err);
            resolve({
              success: false,
              error: `Failed to run merge: ${err.message}`
            });
          });
        });
      } catch (error) {
        console.error('[MERGE] Exception in merge handler:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to merge worktree'
        };
      }
    }
  );

  /**
   * Preview merge conflicts before actually merging
   * Uses the smart merge system to analyze potential conflicts
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_MERGE_PREVIEW,
    async (_, taskId: string): Promise<IPCResult<WorktreeMergeResult>> => {
      console.warn('[IPC] TASK_WORKTREE_MERGE_PREVIEW called with taskId:', taskId);
      try {
        // Ensure Python environment is ready
        if (!pythonEnvManager.isEnvReady()) {
          console.warn('[IPC] Python environment not ready, initializing...');
          const autoBuildSource = getEffectiveSourcePath();
          if (autoBuildSource) {
            const status = await pythonEnvManager.initialize(autoBuildSource);
            if (!status.ready) {
              console.error('[IPC] Python environment failed to initialize:', status.error);
              return { success: false, error: `Python environment not ready: ${status.error || 'Unknown error'}` };
            }
          } else {
            console.error('[IPC] Auto Claude source not found');
            return { success: false, error: 'Python environment not ready and Auto Claude source not found' };
          }
        }

        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          console.error('[IPC] Task not found:', taskId);
          return { success: false, error: 'Task not found' };
        }
        console.warn('[IPC] Found task:', task.specId, 'project:', project.name);

        // Check for uncommitted changes in the main project
        let hasUncommittedChanges = false;
        let uncommittedFiles: string[] = [];
        try {
          const gitStatus = execSync('git status --porcelain', {
            cwd: project.path,
            encoding: 'utf-8'
          });

          if (gitStatus && gitStatus.trim()) {
            // Parse the status output to get file names
            // Format: XY filename (where X and Y are status chars, then space, then filename)
            uncommittedFiles = gitStatus
              .split('\n')
              .filter(line => line.trim())
              .map(line => line.substring(3).trim()); // Skip 2 status chars + 1 space, trim any trailing whitespace

            hasUncommittedChanges = uncommittedFiles.length > 0;
          }
        } catch (e) {
          console.error('[IPC] Failed to check git status:', e);
        }

        const sourcePath = getEffectiveSourcePath();
        if (!sourcePath) {
          console.error('[IPC] Auto Claude source not found');
          return { success: false, error: 'Auto Claude source not found' };
        }

        const runScript = path.join(sourcePath, 'run.py');
        const specDir = path.join(project.path, project.autoBuildPath || '.auto-claude', 'specs', task.specId);
        const args = [
          runScript,
          '--spec', task.specId,
          '--project-dir', project.path,
          '--merge-preview'
        ];

        // Add --base-branch if task was created with a specific base branch
        const taskBaseBranch = getTaskBaseBranch(specDir);
        if (taskBaseBranch) {
          args.push('--base-branch', taskBaseBranch);
          console.warn('[IPC] Using stored base branch for preview:', taskBaseBranch);
        }

        const pythonPath = pythonEnvManager.getPythonPath() || findPythonCommand() || 'python';
        console.warn('[IPC] Running merge preview:', pythonPath, args.join(' '));

        // Get profile environment for consistency
        const previewProfileEnv = getProfileEnv();

        return new Promise((resolve) => {
          // Parse Python command to handle space-separated commands like "py -3"
          const [pythonCommand, pythonBaseArgs] = parsePythonCommand(pythonPath);
          const previewProcess = spawn(pythonCommand, [...pythonBaseArgs, ...args], {
            cwd: sourcePath,
            env: { ...process.env, ...previewProfileEnv, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', DEBUG: 'true' }
          });

          let stdout = '';
          let stderr = '';

          previewProcess.stdout.on('data', (data: Buffer) => {
            const chunk = data.toString();
            stdout += chunk;
            console.warn('[IPC] merge-preview stdout:', chunk);
          });

          previewProcess.stderr.on('data', (data: Buffer) => {
            const chunk = data.toString();
            stderr += chunk;
            console.warn('[IPC] merge-preview stderr:', chunk);
          });

          previewProcess.on('close', (code: number) => {
            console.warn('[IPC] merge-preview process exited with code:', code);
            if (code === 0) {
              try {
                // Parse JSON output from Python
                const result = JSON.parse(stdout.trim());
                console.warn('[IPC] merge-preview result:', JSON.stringify(result, null, 2));
                resolve({
                  success: true,
                  data: {
                    success: result.success,
                    message: result.error || 'Preview completed',
                    preview: {
                      files: result.files || [],
                      conflicts: result.conflicts || [],
                      summary: result.summary || {
                        totalFiles: 0,
                        conflictFiles: 0,
                        totalConflicts: 0,
                        autoMergeable: 0,
                        hasGitConflicts: false
                      },
                      gitConflicts: result.gitConflicts || null,
                      // Include uncommitted changes info for the frontend
                      uncommittedChanges: hasUncommittedChanges ? {
                        hasChanges: true,
                        files: uncommittedFiles,
                        count: uncommittedFiles.length
                      } : null
                    }
                  }
                });
              } catch (parseError) {
                console.error('[IPC] Failed to parse preview result:', parseError);
                console.error('[IPC] stdout:', stdout);
                console.error('[IPC] stderr:', stderr);
                resolve({
                  success: false,
                  error: `Failed to parse preview result: ${stderr || stdout}`
                });
              }
            } else {
              console.error('[IPC] Preview failed with exit code:', code);
              console.error('[IPC] stderr:', stderr);
              console.error('[IPC] stdout:', stdout);
              resolve({
                success: false,
                error: `Preview failed: ${stderr || stdout}`
              });
            }
          });

          previewProcess.on('error', (err: Error) => {
            console.error('[IPC] merge-preview spawn error:', err);
            resolve({
              success: false,
              error: `Failed to run preview: ${err.message}`
            });
          });
        });
      } catch (error) {
        console.error('[IPC] TASK_WORKTREE_MERGE_PREVIEW error:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to preview merge'
        };
      }
    }
  );

  /**
   * Discard the worktree changes
   * Per-spec architecture: Each spec has its own worktree at .worktrees/{spec-name}/
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_DISCARD,
    async (_, taskId: string): Promise<IPCResult<WorktreeDiscardResult>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        // Per-spec worktree path: .worktrees/{spec-name}/
        const worktreePath = path.join(project.path, '.worktrees', task.specId);

        if (!existsSync(worktreePath)) {
          return {
            success: true,
            data: {
              success: true,
              message: 'No worktree to discard'
            }
          };
        }

        try {
          // Get the branch name before removing
          const branch = execSync('git rev-parse --abbrev-ref HEAD', {
            cwd: worktreePath,
            encoding: 'utf-8'
          }).trim();

          // Remove the worktree
          execSync(`git worktree remove --force "${worktreePath}"`, {
            cwd: project.path,
            encoding: 'utf-8'
          });

          // Delete the branch
          try {
            execSync(`git branch -D "${branch}"`, {
              cwd: project.path,
              encoding: 'utf-8'
            });
          } catch {
            // Branch might already be deleted or not exist
          }

          const mainWindow = getMainWindow();
          if (mainWindow) {
            mainWindow.webContents.send(IPC_CHANNELS.TASK_STATUS_CHANGE, taskId, 'backlog');
          }

          return {
            success: true,
            data: {
              success: true,
              message: 'Worktree discarded successfully'
            }
          };
        } catch (gitError) {
          console.error('Git error discarding worktree:', gitError);
          return {
            success: false,
            error: `Failed to discard worktree: ${gitError instanceof Error ? gitError.message : 'Unknown error'}`
          };
        }
      } catch (error) {
        console.error('Failed to discard worktree:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to discard worktree'
        };
      }
    }
  );

  /**
   * List all spec worktrees for a project
   * Per-spec architecture: Each spec has its own worktree at .worktrees/{spec-name}/
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_LIST_WORKTREES,
    async (_, projectId: string): Promise<IPCResult<WorktreeListResult>> => {
      try {
        const project = projectStore.getProject(projectId);
        if (!project) {
          return { success: false, error: 'Project not found' };
        }

        const worktreesDir = path.join(project.path, '.worktrees');
        const worktrees: WorktreeListItem[] = [];

        if (!existsSync(worktreesDir)) {
          return { success: true, data: { worktrees } };
        }

        // Get all directories in .worktrees
        const entries = readdirSync(worktreesDir);
        for (const entry of entries) {
          const entryPath = path.join(worktreesDir, entry);
          const stat = statSync(entryPath);

          // Skip worker directories and non-directories
          if (!stat.isDirectory() || entry.startsWith('worker-')) {
            continue;
          }

          try {
            // Get branch info
            const branch = execSync('git rev-parse --abbrev-ref HEAD', {
              cwd: entryPath,
              encoding: 'utf-8'
            }).trim();

            // Get base branch - the current branch in the main project (where changes will be merged)
            let baseBranch = 'main';
            try {
              baseBranch = execSync('git rev-parse --abbrev-ref HEAD', {
                cwd: project.path,
                encoding: 'utf-8'
              }).trim();
            } catch {
              baseBranch = 'main';
            }

            // Get commit count (cross-platform - no shell syntax)
            let commitCount = 0;
            try {
              const countOutput = execSync(`git rev-list --count ${baseBranch}..HEAD`, {
                cwd: entryPath,
                encoding: 'utf-8',
                stdio: ['pipe', 'pipe', 'pipe']
              }).trim();
              commitCount = parseInt(countOutput, 10) || 0;
            } catch {
              commitCount = 0;
            }

            // Get diff stats (cross-platform - no shell syntax)
            let filesChanged = 0;
            let additions = 0;
            let deletions = 0;
            let diffStat = '';

            try {
              diffStat = execSync(`git diff --shortstat ${baseBranch}...HEAD`, {
                cwd: entryPath,
                encoding: 'utf-8',
                stdio: ['pipe', 'pipe', 'pipe']
              }).trim();

              const filesMatch = diffStat.match(/(\d+) files? changed/);
              const addMatch = diffStat.match(/(\d+) insertions?/);
              const delMatch = diffStat.match(/(\d+) deletions?/);

              if (filesMatch) filesChanged = parseInt(filesMatch[1], 10) || 0;
              if (addMatch) additions = parseInt(addMatch[1], 10) || 0;
              if (delMatch) deletions = parseInt(delMatch[1], 10) || 0;
            } catch {
              // Ignore diff errors
            }

            worktrees.push({
              specName: entry,
              path: entryPath,
              branch,
              baseBranch,
              commitCount,
              filesChanged,
              additions,
              deletions
            });
          } catch (gitError) {
            console.error(`Error getting info for worktree ${entry}:`, gitError);
            // Skip this worktree if we can't get git info
          }
        }

        return { success: true, data: { worktrees } };
      } catch (error) {
        console.error('Failed to list worktrees:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to list worktrees'
        };
      }
    }
  );

  /**
   * Get OrbStack services for a task's worktree
   * Discovers services from docker-compose.yml in the worktree and constructs OrbStack URLs
   * Falls back to spec name if no docker-compose file exists
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_GET_ORBSTACK_SERVICES,
    async (_, taskId: string): Promise<IPCResult<OrbStackService[]>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        // Use worktree path instead of project path
        const worktreePath = path.join(project.path, '.worktrees', task.specId);

        // Check if worktree exists
        if (!existsSync(worktreePath)) {
          return { success: false, error: 'Worktree does not exist for this task' };
        }

        // Use spec ID as the slug (e.g., "003-add-orbstack-browser-open-capability-for-reviews")
        const specSlug = task.specId;
        const services: OrbStackService[] = [];

        // Look for docker-compose file in worktree
        const composePath = findComposeFile(worktreePath);

        // Detect Docker runtime availability
        const runtimeInfo = detectDockerRuntime();

        if (composePath) {
          // Parse services from docker-compose file
          const composeServices = parseComposeServices(composePath);

          if (composeServices.length > 0) {
            // Create OrbStack service entries for each service with status
            for (const composeService of composeServices) {
              const status = runtimeInfo.runtime !== 'none'
                ? getServiceStatus(worktreePath, composeService.name, runtimeInfo.runtime)
                : 'unknown';

              services.push({
                name: composeService.name,
                url: buildOrbStackUrl(composeService.name, specSlug, composeService.containerPort),
                status,
                available: runtimeInfo.runtime !== 'none',
                port: composeService.port
              });
            }
          }
        }

        // Fallback: if no services found, use spec name as default
        if (services.length === 0) {
          services.push({
            name: specSlug,
            url: `http://${specSlug}.orb.local`,
            status: 'unknown',
            available: runtimeInfo.runtime !== 'none'
          });
        }

        return { success: true, data: services };
      } catch (error) {
        console.error('Failed to get OrbStack services:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to get OrbStack services'
        };
      }
    }
  );

  /**
   * Check Docker/OrbStack availability for a task
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_ORBSTACK_CHECK_AVAILABILITY,
    async (_, taskId: string): Promise<IPCResult<DockerRuntimeInfo>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        const worktreePath = path.join(project.path, '.worktrees', task.specId);

        // Check if worktree exists
        if (!existsSync(worktreePath)) {
          return { success: false, error: 'Worktree does not exist' };
        }

        // Check if docker-compose.yml exists
        const composePath = findComposeFile(worktreePath);
        if (!composePath) {
          return {
            success: true,
            data: { hasOrb: false, hasDocker: false, runtime: 'none' }
          };
        }

        // Detect runtime
        const runtimeInfo = detectDockerRuntime();
        return { success: true, data: runtimeInfo };
      } catch (error) {
        console.error('Failed to check OrbStack availability:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to check availability'
        };
      }
    }
  );

  /**
   * Get the status of a specific service
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_ORBSTACK_GET_SERVICE_STATUS,
    async (_, taskId: string, serviceName: string): Promise<IPCResult<{
      status: 'running' | 'stopped' | 'starting' | 'stopping' | 'unknown';
      available: boolean;
    }>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        const worktreePath = path.join(project.path, '.worktrees', task.specId);

        // Check runtime
        const runtimeInfo = detectDockerRuntime();
        if (runtimeInfo.runtime === 'none') {
          return {
            success: true,
            data: { status: 'unknown', available: false }
          };
        }

        const status = getServiceStatus(worktreePath, serviceName, runtimeInfo.runtime);

        return {
          success: true,
          data: { status, available: true }
        };
      } catch (error) {
        console.error('Failed to get service status:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to get service status'
        };
      }
    }
  );

  /**
   * Start a docker compose service
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_ORBSTACK_START_SERVICE,
    async (_, taskId: string, serviceName: string): Promise<IPCResult<{
      success: boolean;
      message: string;
    }>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        const worktreePath = path.join(project.path, '.worktrees', task.specId);

        // Check runtime
        const runtimeInfo = detectDockerRuntime();
        if (runtimeInfo.runtime === 'none') {
          return {
            success: false,
            error: 'Docker or OrbStack not available'
          };
        }

        // Start service in background
        const { spawnSync } = require('child_process');
        const result = spawnSync(
          'docker',
          ['compose', 'up', '-d', serviceName],
          {
            cwd: worktreePath,
            encoding: 'utf-8'
          }
        );

        if (result.error) {
          return {
            success: false,
            error: `Failed to start service: ${result.error.message}`
          };
        }

        // Check if there were errors in stderr (excluding warnings)
        if (result.status !== 0) {
          return {
            success: false,
            error: `Failed to start service: ${result.stderr || 'Unknown error'}`
          };
        }

        return {
          success: true,
          data: { success: true, message: `Service ${serviceName} started` }
        };
      } catch (error) {
        console.error('Failed to start service:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to start service'
        };
      }
    }
  );

  /**
   * Stop a docker compose service
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_ORBSTACK_STOP_SERVICE,
    async (_, taskId: string, serviceName: string): Promise<IPCResult<{
      success: boolean;
      message: string;
    }>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        const worktreePath = path.join(project.path, '.worktrees', task.specId);

        // Check runtime
        const runtimeInfo = detectDockerRuntime();
        if (runtimeInfo.runtime === 'none') {
          return {
            success: false,
            error: 'Docker or OrbStack not available'
          };
        }

        // Stop service
        const { spawnSync } = require('child_process');
        const result = spawnSync(
          'docker',
          ['compose', 'stop', serviceName],
          {
            cwd: worktreePath,
            encoding: 'utf-8'
          }
        );

        if (result.error) {
          return {
            success: false,
            error: `Failed to stop service: ${result.error.message}`
          };
        }

        // Check if there were errors in stderr (excluding warnings)
        if (result.status !== 0) {
          return {
            success: false,
            error: `Failed to stop service: ${result.stderr || 'Unknown error'}`
          };
        }

        return {
          success: true,
          data: { success: true, message: `Service ${serviceName} stopped` }
        };
      } catch (error) {
        console.error('Failed to stop service:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to stop service'
        };
      }
    }
  );
}
