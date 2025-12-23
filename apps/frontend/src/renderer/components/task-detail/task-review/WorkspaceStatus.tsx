import React, { useState, useEffect } from 'react';
import {
  GitBranch,
  FileCode,
  Plus,
  Minus,
  Eye,
  ExternalLink,
  GitMerge,
  FolderX,
  Loader2,
  RotateCcw,
  AlertTriangle,
  CheckCircle,
  GitCommit,
  Terminal,
  Globe,
  ChevronDown,
  Play,
  Square
} from 'lucide-react';
import { Button } from '../../ui/button';
import { Checkbox } from '../../ui/checkbox';
import { Badge } from '../../ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '../../ui/dropdown-menu';
import { cn } from '../../../lib/utils';
import type { Task, WorktreeStatus as WorktreeStatusType, MergeConflict, MergeStats, GitConflictInfo, OrbStackService } from '../../../../shared/types';

interface WorkspaceStatusProps {
  task: Task;
  worktreeStatus: WorktreeStatusType;
  workspaceError: string | null;
  stageOnly: boolean;
  mergePreview: { files: string[]; conflicts: MergeConflict[]; summary: MergeStats; gitConflicts?: GitConflictInfo; uncommittedChanges?: { hasChanges: boolean; files: string[]; count: number } | null } | null;
  isLoadingPreview: boolean;
  isMerging: boolean;
  isDiscarding: boolean;
  onShowDiffDialog: (show: boolean) => void;
  onShowDiscardDialog: (show: boolean) => void;
  onShowConflictDialog: (show: boolean) => void;
  onLoadMergePreview: () => void;
  onStageOnlyChange: (value: boolean) => void;
  onMerge: () => void;
}

/**
 * Displays the workspace status including change summary, merge preview, and action buttons
 */
export function WorkspaceStatus({
  task,
  worktreeStatus,
  workspaceError,
  stageOnly,
  mergePreview,
  isLoadingPreview,
  isMerging,
  isDiscarding,
  onShowDiffDialog,
  onShowDiscardDialog,
  onShowConflictDialog,
  onLoadMergePreview,
  onStageOnlyChange,
  onMerge
}: WorkspaceStatusProps) {
  // State for OrbStack services
  const [orbStackServices, setOrbStackServices] = useState<OrbStackService[]>([]);
  const [dockerAvailable, setDockerAvailable] = useState<boolean>(false);
  const [dockerRuntime, setDockerRuntime] = useState<'orb' | 'docker' | 'none'>('none');

  // Fetch availability + services on mount
  useEffect(() => {
    const fetchServicesAndStatus = async () => {
      try {
        // Check Docker/OrbStack availability
        const availResult = await window.electronAPI.checkOrbStackAvailability(task.id);
        if (availResult.success && availResult.data) {
          setDockerRuntime(availResult.data.runtime);
          setDockerAvailable(availResult.data.runtime !== 'none');
        }

        // Fetch services list
        const result = await window.electronAPI.getOrbStackServices(task.id);
        if (result.success && result.data) {
          setOrbStackServices(result.data);
        }
      } catch {
        // Silently fail - button just won't appear if services can't be fetched
      }
    };
    fetchServicesAndStatus();
  }, [task.id]);

  // Poll status every 10 seconds
  useEffect(() => {
    if (!dockerAvailable || orbStackServices.length === 0) return;

    const pollStatus = async () => {
      try {
        const updatedServices = await Promise.all(
          orbStackServices.map(async (service) => {
            const statusResult = await window.electronAPI.getOrbStackServiceStatus(
              task.id,
              service.name
            );

            if (statusResult.success && statusResult.data) {
              return { ...service, status: statusResult.data.status };
            }
            return service;
          })
        );

        setOrbStackServices(updatedServices);
      } catch {
        // Silently fail - polling errors shouldn't disrupt UI
      }
    };

    pollStatus();
    const interval = setInterval(pollStatus, 10000);

    return () => clearInterval(interval);
  }, [task.id, dockerAvailable, orbStackServices.length]);

  // Handle opening a service URL in the browser
  const handleOpenInBrowser = (service: OrbStackService) => {
    window.electronAPI.openExternal(service.url);
  };

  // Handle starting a service
  const handleStartService = async (service: OrbStackService) => {
    await window.electronAPI.startOrbStackService(task.id, service.name);
    setOrbStackServices(prev =>
      prev.map(s => s.name === service.name ? { ...s, status: 'starting' as const } : s)
    );
  };

  // Handle stopping a service
  const handleStopService = async (service: OrbStackService) => {
    await window.electronAPI.stopOrbStackService(task.id, service.name);
    setOrbStackServices(prev =>
      prev.map(s => s.name === service.name ? { ...s, status: 'stopping' as const } : s)
    );
  };

  // Get status badge for a service
  const getStatusBadge = (service: OrbStackService) => {
    if (!service.available) return null;

    const statusConfig = {
      running: { variant: 'default' as const, icon: null, className: 'bg-green-500/20 text-green-400 border-green-500/30' },
      stopped: { variant: 'destructive' as const, icon: null, className: '' },
      starting: { variant: 'secondary' as const, icon: Loader2, className: 'bg-blue-500/20 text-blue-400 border-blue-500/30' },
      stopping: { variant: 'secondary' as const, icon: Loader2, className: 'bg-yellow-500/20 text-yellow-400 border-yellow-500/30' },
      unknown: { variant: 'secondary' as const, icon: null, className: '' }
    };

    const config = statusConfig[service.status];
    const IconComponent = config.icon;

    return (
      <Badge variant={config.variant} className={cn('text-[10px] px-1.5 py-0.5 ml-1', config.className)}>
        {IconComponent && <IconComponent className="h-2.5 w-2.5 animate-spin mr-0.5" />}
        {service.status}
      </Badge>
    );
  };

  const hasGitConflicts = mergePreview?.gitConflicts?.hasConflicts;
  const hasUncommittedChanges = mergePreview?.uncommittedChanges?.hasChanges;
  const uncommittedCount = mergePreview?.uncommittedChanges?.count || 0;
  const hasAIConflicts = mergePreview && mergePreview.conflicts.length > 0;

  // Determine overall status
  const statusColor = hasGitConflicts
    ? 'warning'
    : hasUncommittedChanges
      ? 'warning'
      : mergePreview && !hasAIConflicts
        ? 'success'
        : 'info';

  return (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      {/* Header with stats */}
      <div className="px-4 py-3 bg-muted/30 border-b border-border">
        <div className="flex items-center justify-between mb-3">
          <h3 className="font-medium text-sm text-foreground flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-purple-400" />
            Build Ready for Review
          </h3>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onShowDiffDialog(true)}
              className="h-7 px-2 text-xs"
            >
              <Eye className="h-3.5 w-3.5 mr-1" />
              View
            </Button>
            {worktreeStatus.worktreePath && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  window.electronAPI.createTerminal({
                    id: `open-${task.id}`,
                    cwd: worktreeStatus.worktreePath!
                  });
                }}
                className="h-7 px-2"
                title="Open in terminal"
              >
                <Terminal className="h-3.5 w-3.5" />
              </Button>
            )}
            {/* Service controls - single service with dropdown */}
            {orbStackServices.length === 1 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!dockerAvailable}
                    className="h-7 px-2"
                    title={!dockerAvailable ? 'Docker/OrbStack not available' : orbStackServices[0].name}
                  >
                    <Globe className="h-3.5 w-3.5" />
                    {getStatusBadge(orbStackServices[0])}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => handleOpenInBrowser(orbStackServices[0])}>
                    <ExternalLink className="h-3.5 w-3.5 mr-2" />
                    Open in Browser
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={(e) => {
                      e.preventDefault();
                      handleStartService(orbStackServices[0]);
                    }}
                    disabled={orbStackServices[0].status === 'running' || orbStackServices[0].status === 'starting'}
                  >
                    <Play className="h-3.5 w-3.5 mr-2" />
                    Start Service
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={(e) => {
                      e.preventDefault();
                      handleStopService(orbStackServices[0]);
                    }}
                    disabled={orbStackServices[0].status === 'stopped' || orbStackServices[0].status === 'stopping'}
                  >
                    <Square className="h-3.5 w-3.5 mr-2" />
                    Stop Service
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {/* Multiple services - dropdown with all services */}
            {orbStackServices.length > 1 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!dockerAvailable}
                    className="h-7 px-2"
                    title={!dockerAvailable ? 'Docker/OrbStack not available' : 'Services'}
                  >
                    <Globe className="h-3.5 w-3.5" />
                    <ChevronDown className="h-3 w-3 ml-0.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {orbStackServices.map((service) => (
                    <React.Fragment key={service.name}>
                      <div className="px-2 py-1.5 text-xs font-medium flex items-center justify-between">
                        <span className="flex items-center gap-1.5">
                          {service.name}
                          {service.port && (
                            <span className="text-muted-foreground font-normal">:{service.port}</span>
                          )}
                        </span>
                        {getStatusBadge(service)}
                      </div>
                      <DropdownMenuItem onClick={() => handleOpenInBrowser(service)}>
                        <ExternalLink className="h-3.5 w-3.5 mr-2" />
                        Open
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={(e) => {
                          e.preventDefault();
                          handleStartService(service);
                        }}
                        disabled={service.status === 'running' || service.status === 'starting'}
                      >
                        <Play className="h-3.5 w-3.5 mr-2" />
                        Start
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={(e) => {
                          e.preventDefault();
                          handleStopService(service);
                        }}
                        disabled={service.status === 'stopped' || service.status === 'stopping'}
                      >
                        <Square className="h-3.5 w-3.5 mr-2" />
                        Stop
                      </DropdownMenuItem>
                    </React.Fragment>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>

        {/* Compact stats row */}
        <div className="flex items-center gap-4 text-xs">
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <FileCode className="h-3.5 w-3.5" />
            <span className="font-medium text-foreground">{worktreeStatus.filesChanged || 0}</span> files
          </span>
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <GitCommit className="h-3.5 w-3.5" />
            <span className="font-medium text-foreground">{worktreeStatus.commitCount || 0}</span> commits
          </span>
          <span className="flex items-center gap-1 text-success">
            <Plus className="h-3.5 w-3.5" />
            <span className="font-medium">{worktreeStatus.additions || 0}</span>
          </span>
          <span className="flex items-center gap-1 text-destructive">
            <Minus className="h-3.5 w-3.5" />
            <span className="font-medium">{worktreeStatus.deletions || 0}</span>
          </span>
        </div>

        {/* Branch info */}
        {worktreeStatus.branch && (
          <div className="mt-2 text-xs text-muted-foreground">
            <code className="bg-background/80 px-1.5 py-0.5 rounded text-[11px]">{worktreeStatus.branch}</code>
            <span className="mx-1.5">→</span>
            <code className="bg-background/80 px-1.5 py-0.5 rounded text-[11px]">{worktreeStatus.baseBranch || 'main'}</code>
          </div>
        )}
      </div>

      {/* Status/Warnings Section */}
      <div className="px-4 py-3 space-y-3">
        {/* Workspace Error */}
        {workspaceError && (
          <div className="flex items-start gap-2 p-2.5 rounded-lg bg-destructive/10 border border-destructive/20">
            <AlertTriangle className="h-4 w-4 text-destructive mt-0.5 flex-shrink-0" />
            <p className="text-sm text-destructive">{workspaceError}</p>
          </div>
        )}

        {/* Uncommitted Changes Warning */}
        {hasUncommittedChanges && (
          <div className="flex items-start gap-2 p-2.5 rounded-lg bg-warning/10 border border-warning/20">
            <AlertTriangle className="h-4 w-4 text-warning mt-0.5 flex-shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-warning">
                {uncommittedCount} uncommitted {uncommittedCount === 1 ? 'change' : 'changes'} in main project
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Commit or stash them before staging to avoid conflicts.
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  window.electronAPI.createTerminal({
                    id: `stash-${task.id}`,
                    cwd: worktreeStatus.worktreePath?.replace('.worktrees/' + task.specId, '') || undefined
                  });
                }}
                className="text-xs h-6 mt-2"
              >
                <Terminal className="h-3 w-3 mr-1" />
                Open Terminal
              </Button>
            </div>
          </div>
        )}

        {/* Loading indicator */}
        {isLoadingPreview && !mergePreview && (
          <div className="flex items-center gap-2 text-muted-foreground text-sm py-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            Checking for conflicts...
          </div>
        )}

        {/* Merge Status */}
        {mergePreview && (
          <div className={cn(
            "flex items-center justify-between p-2.5 rounded-lg border",
            hasGitConflicts
              ? "bg-warning/10 border-warning/20"
              : !hasAIConflicts
                ? "bg-success/10 border-success/20"
                : "bg-warning/10 border-warning/20"
          )}>
            <div className="flex items-center gap-2">
              {hasGitConflicts ? (
                <>
                  <AlertTriangle className="h-4 w-4 text-warning" />
                  <div>
                    <span className="text-sm font-medium text-warning">Branch Diverged</span>
                    <span className="text-xs text-muted-foreground ml-2">AI will resolve</span>
                  </div>
                </>
              ) : !hasAIConflicts ? (
                <>
                  <CheckCircle className="h-4 w-4 text-success" />
                  <span className="text-sm font-medium text-success">Ready to merge</span>
                  <span className="text-xs text-muted-foreground ml-1">
                    {mergePreview.summary.totalFiles} files
                  </span>
                </>
              ) : (
                <>
                  <AlertTriangle className="h-4 w-4 text-warning" />
                  <span className="text-sm font-medium text-warning">
                    {mergePreview.conflicts.length} conflict{mergePreview.conflicts.length !== 1 ? 's' : ''}
                  </span>
                </>
              )}
            </div>
            <div className="flex items-center gap-1">
              {(hasGitConflicts || hasAIConflicts) && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => onShowConflictDialog(true)}
                  className="h-7 text-xs"
                >
                  Details
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                onClick={onLoadMergePreview}
                disabled={isLoadingPreview}
                className="h-7 px-2"
                title="Refresh"
              >
                {isLoadingPreview ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
          </div>
        )}

        {/* Git Conflicts Details */}
        {hasGitConflicts && mergePreview?.gitConflicts && (
          <div className="text-xs text-muted-foreground pl-6">
            Main branch has {mergePreview.gitConflicts.commitsBehind} new commit{mergePreview.gitConflicts.commitsBehind !== 1 ? 's' : ''}.
            {mergePreview.gitConflicts.conflictingFiles.length > 0 && (
              <span className="text-warning">
                {' '}{mergePreview.gitConflicts.conflictingFiles.length} file{mergePreview.gitConflicts.conflictingFiles.length !== 1 ? 's' : ''} need merging.
              </span>
            )}
          </div>
        )}
      </div>

      {/* Actions Footer */}
      <div className="px-4 py-3 bg-muted/20 border-t border-border space-y-3">
        {/* Stage Only Option */}
        <label className="inline-flex items-center gap-2.5 text-sm cursor-pointer select-none px-3 py-2 rounded-lg border border-border bg-background/50 hover:bg-background/80 transition-colors">
          <Checkbox
            checked={stageOnly}
            onCheckedChange={(checked) => onStageOnlyChange(checked === true)}
            className="border-muted-foreground/50 data-[state=checked]:border-primary"
          />
          <span className={cn(
            "transition-colors",
            stageOnly ? "text-foreground" : "text-muted-foreground"
          )}>Stage only (review in IDE before committing)</span>
        </label>

        {/* Primary Actions */}
        <div className="flex gap-2">
          <Button
            variant={hasGitConflicts ? "warning" : "success"}
            onClick={onMerge}
            disabled={isMerging || isDiscarding}
            className="flex-1"
          >
            {isMerging ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                {hasGitConflicts ? 'Resolving...' : stageOnly ? 'Staging...' : 'Merging...'}
              </>
            ) : (
              <>
                <GitMerge className="mr-2 h-4 w-4" />
                {hasGitConflicts
                  ? (stageOnly ? 'Stage with AI Merge' : 'Merge with AI')
                  : (stageOnly ? 'Stage Changes' : 'Merge to Main')}
              </>
            )}
          </Button>
          <Button
            variant="outline"
            size="icon"
            onClick={() => onShowDiscardDialog(true)}
            disabled={isMerging || isDiscarding}
            className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 hover:border-destructive/30"
            title="Discard build"
          >
            <FolderX className="h-4 w-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}
