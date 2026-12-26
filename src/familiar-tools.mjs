// Models often call tools by the names they learned in other coding agents.
// Map those to ours. The result goes through the same schema check, permission
// rules and approvals as any other call.
const NAMES = {
  'process.run': ['bash', 'shell', 'sh', 'terminal', 'run_command', 'run_commands', 'execute_command', 'exec_command', 'run_shell_command', 'shell_command', 'run_terminal_cmd', 'execute_bash', 'process_run'],
  'repo.read': ['read', 'read_file', 'readfile', 'view', 'view_file', 'open_file', 'cat', 'repo_read'],
  'repo.write': ['write', 'write_file', 'writefile', 'create', 'create_file', 'write_to_file', 'save_file', 'repo_write'],
  'repo.patch': ['edit', 'edit_file', 'str_replace', 'str_replace_editor', 'search_replace', 'replace', 'replace_in_file', 'multiedit', 'repo_patch', 'repo.edit', 'repo_edit'],
  'repo.list': ['ls', 'list', 'list_dir', 'list_files', 'list_directory', 'repo_list'],
  'repo.search': ['grep', 'search', 'search_files', 'grep_search', 'ripgrep', 'repo_search', 'repo.grep'],
  'repo.glob': ['glob', 'find', 'find_files', 'file_search', 'repo_glob'],
};
const TARGET = new Map(Object.entries(NAMES).flatMap(([tool, names]) => names.map(name => [name, tool])));

const ARGUMENTS = {
  path: ['file_path', 'filepath', 'filePath', 'filename', 'file', 'target_file', 'absolute_path'],
  content: ['contents', 'file_text', 'text', 'file_content'],
  oldText: ['old_string', 'oldString', 'old_str', 'old_text', 'search', 'before'],
  newText: ['new_string', 'newString', 'new_str', 'new_text', 'replace', 'after'],
  command: ['cmd', 'script', 'bash_command'],
  query: ['pattern', 'regex', 'search_term'],
  pattern: ['glob', 'glob_pattern'],
};

/** Our name for a tool the model called by another agent's name, or null. */
export function familiarCall(name, tools) {
  const target = TARGET.get(String(name || '').toLowerCase().replace(/^(?:functions|default_api|tools)[.:]/, '').replace(/-/g, '_'));
  return target && tools.some(tool => tool.name === target) ? target : null;
}

/** Rename arguments our schema does not know. Never overwrites one the model did give. */
export function familiarArguments(args, schema) {
  const known = schema?.properties;
  if (!known || !Object.keys(args).some(key => !Object.hasOwn(known, key))) return args;
  const out = { ...args };
  for (const [ours, theirs] of Object.entries(ARGUMENTS)) {
    if (!Object.hasOwn(known, ours) || out[ours] !== undefined) continue;
    const match = theirs.find(key => out[key] !== undefined && !Object.hasOwn(known, key));
    if (match) { out[ours] = out[match]; delete out[match]; }
  }
  return out;
}
