const status = document.querySelector('#status');
const body = document.querySelector('#results');

function number(value) { return new Intl.NumberFormat('en').format(value); }

function cell(label) {
  const td = document.createElement('td');
  td.dataset.label = label;
  return td;
}

function row(entry, rank) {
  const tr = document.createElement('tr');
  const repository = cell('Repository');
  const link = document.createElement('a');
  link.href = `https://github.com/${encodeURI(entry.repository)}/tree/${encodeURIComponent(entry.commit)}`;
  const title = document.createElement('strong');
  title.textContent = `${rank}. ${entry.repository}`;
  link.append(title);
  const task = document.createElement('small');
  task.textContent = entry.task;
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = `${entry.selectedFiles.length} selected files`;
  const files = document.createElement('ul');
  entry.selectedFiles.forEach((file) => {
    const item = document.createElement('li');
    item.textContent = file;
    files.append(item);
  });
  details.append(summary, files);
  repository.append(link, task, details);

  const language = cell('Language');
  language.textContent = entry.language;
  const context = cell('Context');
  const contextValue = document.createElement('span');
  contextValue.className = 'td-numeric';
  contextValue.textContent = `${number(entry.baselineTokens)} → ${number(entry.selectedTokens)}`;
  context.append(contextValue);
  const reduction = cell('Reduction');
  const reductionValue = document.createElement('strong');
  reductionValue.className = 'td-accent';
  reductionValue.textContent = `${entry.reductionPercent.toFixed(1)}%`;
  reduction.append(reductionValue);
  const recall = cell('File recall');
  const recallValue = document.createElement('strong');
  recallValue.textContent = `${Math.round(entry.requiredFileRecall * 100)}%`;
  recall.append(recallValue);
  const anchorRecall = cell('Anchor recall');
  const anchorRecallValue = document.createElement('strong');
  anchorRecallValue.textContent = `${Math.round(entry.requiredAnchorRecall * 100)}%`;
  anchorRecall.append(anchorRecallValue);
  tr.append(repository, language, context, reduction, recall, anchorRecall);
  return tr;
}

try {
  const response = await fetch('./data/results.json');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data.entries)) throw new Error('The result file has an invalid shape.');
  if (!data.entries?.length) {
    status.textContent = 'No published benchmark entries yet.';
  } else {
    data.entries.forEach((entry, index) => body.append(row(entry, index + 1)));
    const average = data.entries.reduce((sum, entry) => sum + entry.reductionPercent, 0) / data.entries.length;
    const recall = data.entries.reduce((sum, entry) => sum + entry.requiredAnchorRecall, 0) / data.entries.length;
    document.querySelector('#repo-count').textContent = String(data.entries.length);
    document.querySelector('#average-reduction').textContent = `${average.toFixed(1)}%`;
    document.querySelector('#recall').textContent = `${Math.round(recall * 100)}%`;
    status.textContent = `Updated ${new Date(data.generatedAt).toLocaleDateString()}. Token estimates are model-independent.`;
  }
} catch (error) {
  status.classList.add('td-error');
  status.textContent = `Benchmark data could not be loaded. ${error.message}`;
}
