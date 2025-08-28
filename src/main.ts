import * as core from '@actions/core';
import { getOctokit } from '@actions/github';
import * as yaml from 'js-yaml';
import * as mustache from 'mustache';
import * as fs from 'fs';
import * as path from 'path';

interface ActionInputs {
  dataPath: string;
  templateSyntax: 'mustache' | 'shell' | 'erb' | 'ruby';
  templateRepo?: string;
  templateBranch?: string;
  templateTag?: string;
  templatePath: string;
  recurse: boolean;
  outputType: 'artifact' | 'branch' | 'pr' | 'merge';
  outputPath: string;
  githubToken: string;
}

interface FileContent {
  path: string;
  content: string;
}

class ReplaceholdersAction {
  private octokit: ReturnType<typeof getOctokit>;
  private inputs: ActionInputs;
  private data: any;
  private createdBranch?: string;
  private createdPRNumber?: number;

  constructor() {
    this.inputs = this.getInputs();
    this.octokit = getOctokit(this.inputs.githubToken);
  }

  private getInputs(): ActionInputs {
    return {
      dataPath: core.getInput('data-path', { required: true }),
      templateSyntax: core.getInput('template-syntax') as any || 'mustache',
      templateRepo: core.getInput('template-repo') || undefined,
      templateBranch: core.getInput('template-branch') || undefined,
      templateTag: core.getInput('template-tag') || undefined,
      templatePath: core.getInput('template-path', { required: true }),
      recurse: core.getBooleanInput('recurse'),
      outputType: core.getInput('output-type') as any || 'artifact',
      outputPath: core.getInput('output-path', { required: true }),
      githubToken: core.getInput('github-token', { required: true })
    };
  }

  async run(): Promise<void> {
    try {
      core.info('Starting replaceholders action...');
      
      // Load data from YAML file
      await this.loadData();
      
      // Fetch template files
      const templateFiles = await this.fetchTemplateFiles();
      
      // Process templates with placeholder replacement
      const processedFiles = await this.processTemplates(templateFiles);
      
      // Handle output based on output type
      await this.handleOutput(processedFiles);
      
      core.setOutput('files-processed', processedFiles.length);
      core.info(`Successfully processed ${processedFiles.length} files`);
      
    } catch (error) {
      core.setFailed(`Action failed with error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async loadData(): Promise<void> {
    try {
      const dataContent = fs.readFileSync(this.inputs.dataPath, 'utf8');
      this.data = yaml.load(dataContent);
      core.info(`Loaded data from ${this.inputs.dataPath}`);
    } catch (error) {
      throw new Error(`Failed to load data from ${this.inputs.dataPath}: ${error}`);
    }
  }

  private async fetchTemplateFiles(): Promise<FileContent[]> {
    const context = require('@actions/github').context;
    const owner = this.inputs.templateRepo ? this.inputs.templateRepo.split('/')[0] : context.repo.owner;
    const repo = this.inputs.templateRepo ? this.inputs.templateRepo.split('/')[1] : context.repo.repo;
    
    // Determine ref (branch, tag, or default)
    let ref = this.inputs.templateBranch || this.inputs.templateTag;
    if (!ref) {
      const repoInfo = await this.octokit.rest.repos.get({ owner, repo });
      ref = repoInfo.data.default_branch;
    }

    core.info(`Fetching templates from ${owner}/${repo} at ref ${ref}, path: ${this.inputs.templatePath}`);

    try {
      // Get content from GitHub
      const response = await this.octokit.rest.repos.getContent({
        owner,
        repo,
        path: this.inputs.templatePath,
        ref
      });

      const files: FileContent[] = [];

      if (Array.isArray(response.data)) {
        // Directory
        if (!this.inputs.recurse) {
          throw new Error('Path points to a directory but recurse is false');
        }
        
        for (const item of response.data) {
          if (item.type === 'file') {
            const fileContent = await this.fetchSingleFile(owner, repo, item.path, ref);
            files.push(fileContent);
          } else if (item.type === 'dir' && this.inputs.recurse) {
            const subdirFiles = await this.fetchDirectoryRecursive(owner, repo, item.path, ref);
            files.push(...subdirFiles);
          }
        }
      } else {
        // Single file
        if ('content' in response.data && response.data.content) {
          const content = Buffer.from(response.data.content, 'base64').toString('utf8');
          files.push({
            path: response.data.path,
            content
          });
        }
      }

      return files;
    } catch (error) {
      throw new Error(`Failed to fetch template files: ${error}`);
    }
  }

  private async fetchSingleFile(owner: string, repo: string, filePath: string, ref: string): Promise<FileContent> {
    const response = await this.octokit.rest.repos.getContent({
      owner,
      repo,
      path: filePath,
      ref
    });

    if (Array.isArray(response.data) || !('content' in response.data)) {
      throw new Error(`Expected file but got directory: ${filePath}`);
    }

    const content = Buffer.from(response.data.content, 'base64').toString('utf8');
    return { path: filePath, content };
  }

  private async fetchDirectoryRecursive(owner: string, repo: string, dirPath: string, ref: string): Promise<FileContent[]> {
    const response = await this.octokit.rest.repos.getContent({
      owner,
      repo,
      path: dirPath,
      ref
    });

    const files: FileContent[] = [];

    if (Array.isArray(response.data)) {
      for (const item of response.data) {
        if (item.type === 'file') {
          const fileContent = await this.fetchSingleFile(owner, repo, item.path, ref);
          files.push(fileContent);
        } else if (item.type === 'dir') {
          const subdirFiles = await this.fetchDirectoryRecursive(owner, repo, item.path, ref);
          files.push(...subdirFiles);
        }
      }
    }

    return files;
  }

  private async processTemplates(templateFiles: FileContent[]): Promise<FileContent[]> {
    const processedFiles: FileContent[] = [];

    for (const file of templateFiles) {
      core.info(`Processing template: ${file.path}`);
      const processedContent = await this.replaceePlaceholders(file.content);
      processedFiles.push({
        path: file.path,
        content: processedContent
      });
    }

    return processedFiles;
  }

  private async replaceePlaceholders(content: string): Promise<string> {
    let processedContent = content;
    
    // Remove [*] and [] from placeholder paths
    processedContent = this.preprocessPlaceholders(processedContent);
    
    // Get maximum depth of data structure
    const maxDepth = this.getMaxDepth(this.data);
    
    // Process placeholders by depth, starting from deepest to shallowest
    for (let depth = maxDepth; depth >= 1; depth--) {
      processedContent = this.processPlaceholdersByDepth(processedContent, depth);
    }

    return processedContent;
  }

  private preprocessPlaceholders(content: string): string {
    // Remove [*] and [] from placeholder paths
    const placeholderRegex = this.getPlaceholderRegex();
    return content.replace(placeholderRegex, (match, path) => {
      const cleanPath = path.replace(/\[\*?\]/g, '');
      return this.formatPlaceholder(cleanPath);
    });
  }

  private getPlaceholderRegex(): RegExp {
    switch (this.inputs.templateSyntax) {
      case 'mustache':
        return /\{\{\s*([^}]+)\s*\}\}/g;
      case 'shell':
        return /\$\{\s*([^}]+)\s*\}/g;
      case 'erb':
      case 'ruby':
        return /<%=\s*([^%]+)\s*%>/g;
      default:
        throw new Error(`Unsupported template syntax: ${this.inputs.templateSyntax}`);
    }
  }

  private formatPlaceholder(path: string): string {
    switch (this.inputs.templateSyntax) {
      case 'mustache':
        return `{{ ${path} }}`;
      case 'shell':
        return `\${ ${path} }`;
      case 'erb':
      case 'ruby':
        return `<%= ${path} %>`;
      default:
        throw new Error(`Unsupported template syntax: ${this.inputs.templateSyntax}`);
    }
  }

  private processPlaceholdersByDepth(content: string, targetDepth: number): string {
    const lines = content.split('\n');
    const processedLines: string[] = [];

    for (const line of lines) {
      const placeholderRegex = this.getPlaceholderRegex();
      placeholderRegex.lastIndex = 0; // Reset regex state
      const matches = Array.from(line.matchAll(placeholderRegex));
      
      if (matches.length === 0) {
        processedLines.push(line);
        continue;
      }

      let currentLine = line;
      let lineProcessed = false;
      
      for (const match of matches) {
        const path = match[1].trim();
        if (path.startsWith('.')) {
          const pathParts = path.substring(1).split('.').filter(p => p.length > 0);
          
          // Only process placeholders with the target depth
          if (pathParts.length === targetDepth) {
            const value = this.getValueAtPath(this.data, pathParts);
            
            if (Array.isArray(value)) {
              // Handle array expansion - expand into multiple lines
              const expandedLines = this.expandArrayPlaceholder(currentLine, path, value, pathParts);
              processedLines.push(...expandedLines);
              lineProcessed = true;
              break;
            } else if (value !== undefined) {
              // Simple replacement
              currentLine = currentLine.replace(match[0], String(value));
            }
          }
        }
      }
      
      if (!lineProcessed) {
        processedLines.push(currentLine);
      }
    }

    return processedLines.join('\n');
  }

  private expandArrayPlaceholder(line: string, placeholderPath: string, arrayValue: any[], pathParts: string[]): string[] {
    const expandedLines: string[] = [];
    
    for (let i = 0; i < arrayValue.length; i++) {
      const item = arrayValue[i];
      let newLine = line;
      
      // Create a fresh regex for each iteration
      const placeholderRegex = this.getPlaceholderRegex();
      const match = placeholderRegex.exec(line);
      
      // The placeholderPath starts with '.' but the match[1] contains the full path including '.'
      if (match && match[1].trim() === placeholderPath) {
        if (typeof item === 'object' && item !== null) {
          // For objects, add index to parent key and keep placeholder for further processing
          const parentKey = pathParts[pathParts.length - 1];
          const indexedParentKey = `${parentKey}[${i}]`;
          const newPath = '.' + pathParts.slice(0, -1).concat(indexedParentKey).join('.');
          const newPlaceholder = this.formatPlaceholder(newPath);
          newLine = line.replace(match[0], newPlaceholder);
        } else {
          // For primitive values, replace directly with the value
          newLine = line.replace(match[0], String(item));
        }
      }
      
      expandedLines.push(newLine);
    }
    
    return expandedLines;
  }

  private getValueAtPath(obj: any, pathParts: string[]): any {
    let current = obj;
    
    for (const part of pathParts) {
      // Handle indexed access like "items[0]"
      const indexMatch = part.match(/^(.+)\[(\d+)\]$/);
      if (indexMatch) {
        const [, key, index] = indexMatch;
        current = current?.[key]?.[parseInt(index, 10)];
      } else {
        current = current?.[part];
      }
      
      if (current === undefined) {
        return undefined;
      }
    }
    
    return current;
  }

  private getMaxDepth(obj: any, currentDepth = 0): number {
    if (typeof obj !== 'object' || obj === null) {
      return currentDepth;
    }

    let maxDepth = currentDepth;
    
    for (const key of Object.keys(obj)) {
      const childDepth = this.getMaxDepth(obj[key], currentDepth + 1);
      maxDepth = Math.max(maxDepth, childDepth);
    }
    
    return maxDepth;
  }

  private async handleOutput(processedFiles: FileContent[]): Promise<void> {
    // Ensure output directory exists
    const outputDir = path.dirname(this.inputs.outputPath);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    // Write processed files to output path
    for (const file of processedFiles) {
      const outputFilePath = path.join(this.inputs.outputPath, path.basename(file.path));
      fs.writeFileSync(outputFilePath, file.content);
      core.info(`Written processed file: ${outputFilePath}`);
    }

    switch (this.inputs.outputType) {
      case 'artifact':
        await this.handleArtifactOutput(processedFiles);
        break;
      case 'branch':
        await this.handleBranchOutput(processedFiles);
        break;
      case 'pr':
        await this.handlePROutput(processedFiles);
        break;
      case 'merge':
        await this.handleMergeOutput(processedFiles);
        break;
      default:
        throw new Error(`Unsupported output type: ${this.inputs.outputType}`);
    }
  }

  private async handleArtifactOutput(processedFiles: FileContent[]): Promise<void> {
    try {
      // Create artifact using Actions toolkit
      const artifact = require('@actions/artifact');
      const artifactClient = artifact.create();
      
      const artifactName = `replaceholders-output-${Date.now()}`;
      const files = processedFiles.map(f => path.join(this.inputs.outputPath, path.basename(f.path)));
      
      await artifactClient.uploadArtifact(artifactName, files, this.inputs.outputPath);
      core.setOutput('output-location', `artifact:${artifactName}`);
      core.info(`Created artifact: ${artifactName}`);
    } catch (error) {
      core.warning(`Failed to create artifact: ${error}. Files are available at: ${this.inputs.outputPath}`);
      core.setOutput('output-location', `files:${this.inputs.outputPath}`);
    }
  }

  private async handleBranchOutput(processedFiles: FileContent[]): Promise<void> {
    const context = require('@actions/github').context;
    const branchName = `replaceholders-output-${Date.now()}`;
    this.createdBranch = branchName;
    
    // Get the default branch SHA
    const defaultBranch = await this.octokit.rest.repos.get({
      owner: context.repo.owner,
      repo: context.repo.repo
    });
    
    const baseSha = await this.octokit.rest.git.getRef({
      owner: context.repo.owner,
      repo: context.repo.repo,
      ref: `heads/${defaultBranch.data.default_branch}`
    });

    // Create new branch
    await this.octokit.rest.git.createRef({
      owner: context.repo.owner,
      repo: context.repo.repo,
      ref: `refs/heads/${branchName}`,
      sha: baseSha.data.object.sha
    });

    // Create blobs and tree
    const blobs = await Promise.all(processedFiles.map(async (file) => {
      const blob = await this.octokit.rest.git.createBlob({
        owner: context.repo.owner,
        repo: context.repo.repo,
        content: Buffer.from(file.content).toString('base64'),
        encoding: 'base64'
      });
      return {
        path: path.basename(file.path),
        mode: '100644' as const,
        type: 'blob' as const,
        sha: blob.data.sha
      };
    }));

    const tree = await this.octokit.rest.git.createTree({
      owner: context.repo.owner,
      repo: context.repo.repo,
      tree: blobs
    });

    // Create commit
    const commit = await this.octokit.rest.git.createCommit({
      owner: context.repo.owner,
      repo: context.repo.repo,
      message: 'Add processed files from replaceholders action',
      tree: tree.data.sha,
      parents: [baseSha.data.object.sha]
    });

    // Update branch reference
    await this.octokit.rest.git.updateRef({
      owner: context.repo.owner,
      repo: context.repo.repo,
      ref: `heads/${branchName}`,
      sha: commit.data.sha
    });

    core.setOutput('output-location', `branch:${branchName}`);
    core.info(`Created branch: ${branchName}`);
  }

  private async handlePROutput(processedFiles: FileContent[]): Promise<void> {
    await this.handleBranchOutput(processedFiles);
    
    const context = require('@actions/github').context;
    const branchName = this.createdBranch!;
    
    const defaultBranch = await this.octokit.rest.repos.get({
      owner: context.repo.owner,
      repo: context.repo.repo
    });

    const pr = await this.octokit.rest.pulls.create({
      owner: context.repo.owner,
      repo: context.repo.repo,
      title: 'Processed files from replaceholders action',
      head: branchName,
      base: defaultBranch.data.default_branch,
      body: `This PR contains processed files from the replaceholders action.\n\nFiles processed: ${processedFiles.length}`
    });

    this.createdPRNumber = pr.data.number;
    core.setOutput('output-location', `pr:${pr.data.number}`);
    core.info(`Created PR: #${pr.data.number}`);
  }

  private async handleMergeOutput(processedFiles: FileContent[]): Promise<void> {
    await this.handlePROutput(processedFiles);
    
    const context = require('@actions/github').context;
    const prNumber = this.createdPRNumber!;
    
    // Merge the PR
    await this.octokit.rest.pulls.merge({
      owner: context.repo.owner,
      repo: context.repo.repo,
      pull_number: prNumber,
      merge_method: 'merge'
    });

    // Delete the branch
    const branchName = this.createdBranch!;
    await this.octokit.rest.git.deleteRef({
      owner: context.repo.owner,
      repo: context.repo.repo,
      ref: `heads/${branchName}`
    });

    core.setOutput('output-location', `merged:${prNumber}`);
    core.info(`Merged PR #${prNumber} and deleted branch`);
  }
}

// Main execution
async function main(): Promise<void> {
  const action = new ReplaceholdersAction();
  await action.run();
}

if (require.main === module) {
  main();
}

export { ReplaceholdersAction };