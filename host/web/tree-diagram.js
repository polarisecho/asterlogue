function renderTreeDiagram(target, roots, getChildren, rootName, showDetails, loadDescendants, getContacts) {
  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function button(text, label, click) {
    const control = element('button', 'tree-action', text);
    control.type = 'button';
    control.title = label;
    control.setAttribute('aria-label', label);
    control.addEventListener('click', click);
    return control;
  }

  const shell = element('div', 'tree-map');
  const viewport = element('div', 'tree-map-viewport');
  viewport.tabIndex = 0;
  viewport.setAttribute('aria-label', '标签树画布，方向键平移，加减键缩放');
  const canvas = element('canvas', 'tree-map-lines');
  canvas.setAttribute('aria-hidden', 'true');
  const world = element('div', 'tree-map-world');
  viewport.append(canvas, world);
  const toolbar = element('div', 'tree-map-tools');
  const popup = element('section', 'tree-map-popup');
  popup.setAttribute('aria-label', '节点详情');
  popup.hidden = true;
  shell.append(viewport, toolbar, popup);
  target.replaceChildren(shell);

  const root = { node: { name: rootName }, x: 0, y: 0, depth: 0, open: true };
  const camera = { x: 0, y: 0, scale: 1 };
  const pointers = new Map();
  let width = 0;
  let height = 0;
  let frame = 0;
  let disposed = false;
  let selected;
  let visible = [];
  let descendantSource;
  let contactView;

  function variation(value, index) {
    let hash = 0;
    for (const char of value) hash = Math.imul(31, hash) + char.codePointAt(0) | 0;
    return (Math.imul(hash ^ (index * 79), 0x45d9f3b) >>> 0) / 4294967296;
  }

  function graft(parent, nodes) {
    const angleRange = parent.depth ? Math.min(2.55, Math.max(.86, parent.sector * 1.8)) : Math.PI * 2;
    const slot = angleRange / Math.max(1, nodes.length);
    const start = parent.depth ? parent.angle - angleRange / 2 : -Math.PI * .73;
    parent.children = nodes.map((node, index) => {
      const seed = node.id || node.name;
      const angle = start + slot * (index + .14 + variation(seed, 1) * .72);
      const bend = (variation(seed, 3) - .5) * 1.1;
      const distance = parent.depth
        ? 105 + Math.min(164, nodes.length * 5) + variation(seed, 2) * 106
        : 123 + variation(seed, 2) * 90;
      return {
        node, parent, angle, bend, sector: slot, depth: parent.depth + 1,
        x: parent.x + Math.cos(angle) * distance,
        y: parent.y + Math.sin(angle) * distance,
        reverse: Math.cos(angle) < -.18,
      };
    });
  }

  function draw() {
    frame = 0;
    if (!width || !height) return;
    const { x, y, scale } = camera;
    world.classList.toggle('zoomed-out', scale < .56);
    world.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    const density = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(width * density);
    const pixelHeight = Math.round(height * density);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(density, 0, 0, density, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.translate(x, y);
    ctx.scale(scale, scale);
    if (contactView) {
      for (const { x: endX, y: endY, link } of contactView.neighbors) {
        ctx.strokeStyle = ['#676460', '#aaa59e', '#e7e1d7'][link.strength - 1];
        ctx.lineWidth = (.8 + link.strength * .35) / scale;
        ctx.setLineDash([5 / scale, 4 / scale]);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(endX, endY);
        ctx.stroke();
      }
      return;
    }
    ctx.setLineDash([]);
    ctx.lineWidth = 1 / scale;
    for (const { parent, x: endX, y: endY, angle, bend, depth } of visible.slice(1)) {
      const distance = Math.hypot(endX - parent.x, endY - parent.y);
      const fromAngle = (parent.depth ? parent.angle : angle) + bend;
      const endAngle = angle - bend * .4;
      const outward = Math.min(58, distance * .37);
      ctx.strokeStyle = depth === 1 ? '#66635f' : '#514f4c';
      ctx.beginPath();
      ctx.moveTo(parent.x, parent.y);
      ctx.bezierCurveTo(
        parent.x + Math.cos(fromAngle) * outward, parent.y + Math.sin(fromAngle) * outward,
        endX - Math.cos(endAngle) * distance * .36, endY - Math.sin(endAngle) * distance * .36,
        endX, endY,
      );
      ctx.stroke();
    }
  }

  function repaint() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function updateBranches() {
    visible = [root];
    for (const entry of visible) {
      const all = entry.showAll || entry.parent?.allVisible;
      entry.allVisible = all;
      if (all || entry.open) for (const child of entry.children ?? []) visible.push(child);
      entry.control ??= nodeControl(entry, () => select(entry));
    }
    if (!contactView) renderNodes(visible);
  }

  function nodeControl(entry, click) {
    const { node, link, depth, reverse, x, y } = entry;
    const control = element('button', 'tree-map-node' + (depth ? '' : ' tree-map-root'));
    control.type = 'button';
    const relation = link && [link.direction, link.kind, ['弱', '中', '强'][link.strength - 1]].filter(Boolean).join(' ');
    control.title = [node.path || node.name, relation].filter(Boolean).join(' · ');
    control.setAttribute('aria-label', control.title);
    control.style.left = x + 'px';
    control.style.top = y + 'px';
    control.dataset.reverse = String(!!reverse);
    control.dataset.depth = String(depth);
    const caption = element('span', 'tree-map-caption', node.name);
    if (link) caption.append(element('small', 'tree-map-link-kind', relation));
    control.append(caption);
    control.addEventListener('click', click);
    return control;
  }

  function renderNodes(entries) {
    const focused = document.activeElement;
    world.replaceChildren(...entries.map(entry => entry.control));
    if (world.contains(focused)) focused.focus({ preventScroll: true });
    repaint();
  }

  function fit() {
    if (!width || !height) return;
    if (contactView) {
      camera.scale = Math.min(1.15, width / 490, height / 420);
      camera.x = width / 2;
      camera.y = height * .39;
      repaint();
      return;
    }
    const left = Math.min(...visible.map(entry => entry.x)) - 78;
    const right = Math.max(...visible.map(entry => entry.x)) + 78;
    const top = Math.min(...visible.map(entry => entry.y)) - 60;
    const bottom = Math.max(...visible.map(entry => entry.y)) + 55;
    camera.scale = Math.min(1.12, width / (right - left), height / (bottom - top));
    camera.x = (width - (left + right) * camera.scale) / 2;
    camera.y = (height - (top + bottom) * camera.scale) / 2;
    repaint();
  }

  function zoom(factor, anchorX = width / 2, anchorY = height / 2) {
    const scale = Math.max(.04, Math.min(3.5, camera.scale * factor));
    camera.x = anchorX - (anchorX - camera.x) * scale / camera.scale;
    camera.y = anchorY - (anchorY - camera.y) * scale / camera.scale;
    camera.scale = scale;
    repaint();
  }

  function closePopup() {
    if (contactView) returnToTree(false);
    selected?.control.setAttribute('aria-pressed', 'false');
    selected = undefined;
    popup.hidden = true;
    popup.replaceChildren();
  }

  function select(entry) {
    closePopup();
    if (entry === root) return;
    selected = entry;
    entry.control.setAttribute('aria-pressed', 'true');
    const title = element('h3', '', entry.node.name);
    const header = element('div', 'tree-map-popup-head');
    const close = button('×', '关闭节点详情', () => {
      closePopup();
      entry.control.focus({ preventScroll: true });
    });
    header.append(title, close);
    const expand = button('展开子节点', '展开子节点', () => void changeBranch());
    const allDescendants = descendantButton(entry, '显示全部子节点', '关闭全部子节点');
    const actions = element('div', 'tree-map-popup-actions');
    actions.append(expand, allDescendants);
    if (getContacts && !entry.node.virtual) actions.append(button('联系线', '查看联系线', () => {
      contactView = { origin: entry, treeCamera: { ...camera }, neighbors: [] };
      shell.classList.add('showing-contacts');
      fit();
      void showContactNode(entry.node);
    }));
    const details = element('div', 'tree-map-popup-body');
    if (!entry.node.virtual) showDetails(details, entry.node);
    popup.replaceChildren(header, actions, details);
    popup.hidden = false;

    function setBranchLabel() {
      expand.hidden = !!entry.children && !entry.children.length;
      allDescendants.hidden = expand.hidden;
      expand.disabled = !!entry.allVisible;
      const label = entry.open ? '收起子节点' : '展开子节点';
      expand.textContent = label;
      expand.title = label;
      expand.setAttribute('aria-label', label);
    }

    async function changeBranch() {
      const open = !entry.open;
      if (!entry.children) {
        expand.disabled = true;
        expand.textContent = '正在展开…';
        try {
          entry.loading ??= getChildren(entry.node);
          const nodes = await entry.loading;
          if (disposed) return;
          if (!entry.children) graft(entry, nodes);
        } catch {
          expand.textContent = '展开失败，重试';
          return;
        } finally {
          entry.loading = undefined;
          expand.disabled = !!entry.allVisible;
        }
      }
      entry.open = open && !!entry.children.length;
      setBranchLabel();
      updateBranches();
    }

    setBranchLabel();
    if (!entry.children) void changeBranch();
  }

  function returnToTree(reopen) {
    const { origin, treeCamera } = contactView;
    contactView = undefined;
    shell.classList.remove('showing-contacts');
    Object.assign(camera, treeCamera);
    renderNodes(visible);
    selected = origin;
    if (reopen) select(origin);
    origin.control.focus({ preventScroll: true });
  }

  async function showContactNode(node) {
    const view = contactView;
    const center = { node, depth: 0, x: 0, y: 0 };
    view.center = center;
    view.neighbors = [];
    center.control = nodeControl(center, () => detailsFor(center));
    center.control.setAttribute('aria-pressed', 'true');
    renderNodes([center]);
    const status = element('p', 'tree-map-contact-status', '正在读取联系…');
    status.setAttribute('role', 'status');
    detailsFor(center);
    popup.querySelector('.tree-action').focus({ preventScroll: true });
    try {
      const links = await getContacts(node);
      if (disposed || contactView !== view || view.center !== center) return;
      const nearest = new Map();
      for (const link of links) {
        if (!nearest.has(link.node.id)) nearest.set(link.node.id, link);
      }
      const positions = [[90, -97], [-90, -97], [125, -7], [-125, -7], [88, 79], [-88, 79]];
      view.neighbors = [...nearest.values()].slice(0, positions.length).map((link, index) => {
        const [x, y] = positions[index];
        const entry = { node: link.node, link, depth: 1, x, y, reverse: x < 0 };
        entry.control = nodeControl(entry, () => {
          if (entry.node.classicContact) detailsFor(entry);
          else void showContactNode(entry.node);
        });
        return entry;
      });
      renderNodes([center, ...view.neighbors]);
      status.textContent = '';
      if (!nearest.size) status.textContent = '暂无已保存的联系。';
      if (nearest.size > positions.length) status.textContent =
        `图中显示强度最高的 ${positions.length} 个节点，共 ${nearest.size} 个。完整联系见下方。`;
      status.hidden = !status.textContent;
    } catch {
      if (disposed || contactView !== view || view.center !== center) return;
      status.textContent = '联系读取失败。';
      status.append(' ', button('重试', '重新读取联系', () => void showContactNode(node)));
    }

    function detailsFor(entry) {
      for (const item of [center, ...view.neighbors]) item.control.setAttribute('aria-pressed', String(item === entry));
      const header = element('div', 'tree-map-popup-head');
      header.append(element('h3', '', entry.node.name),
        button('返回树图', '返回树图', () => returnToTree(true)));
      const details = element('div', 'tree-map-popup-body');
      if (entry === center) details.append(status);
      else details.append(element('p', '', entry.node.path));
      showDetails(details, entry.node, true);
      popup.replaceChildren(header, details);
      popup.hidden = false;
    }
  }

  function descendantButton(entry, showLabel, hideLabel) {
    const toggle = button(showLabel, showLabel, async () => {
      const expand = !entry.showAll;
      toggle.disabled = true;
      try {
        if (expand) {
          descendantSource ??= loadDescendants();
          const childrenFor = await descendantSource;
          if (disposed) return;
          const branch = [entry];
          for (const item of branch) {
            if (!item.children) graft(item, childrenFor(item.node));
            branch.push(...item.children);
          }
        }
        entry.showAll = expand;
        const label = expand ? hideLabel : showLabel;
        toggle.textContent = label;
        toggle.title = label;
        toggle.setAttribute('aria-label', label);
        toggle.setAttribute('aria-pressed', String(expand));
        updateBranches();
        if (selected && !visible.includes(selected)) closePopup();
        else if (selected) {
          const manual = popup.querySelector('.tree-map-popup-actions button');
          manual.disabled = !!selected.allVisible;
        }
        if (entry === root) fit();
      } catch {
        descendantSource = undefined;
        toggle.textContent = '加载失败，重试';
      } finally {
        toggle.disabled = false;
      }
    });
    const label = entry.showAll ? hideLabel : showLabel;
    toggle.textContent = label;
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('aria-pressed', String(!!entry.showAll));
    return toggle;
  }

  const allNodes = descendantButton(root, '显示全部节点', '关闭全部节点');
  allNodes.classList.add('tree-map-all-nodes');
  toolbar.append(
    button('−', '缩小', () => zoom(1 / 1.25)),
    button('+', '放大', () => zoom(1.25)),
    button('全览', '适应整个标签树', fit),
    allNodes,
  );
  shell.addEventListener('personal-links-changed', () => {
    if (contactView) void showContactNode(contactView.center.node);
  });

  viewport.addEventListener('wheel', event => {
    event.preventDefault();
    const rect = viewport.getBoundingClientRect();
    const factor = Math.exp(Math.max(-.4, Math.min(.4, -event.deltaY * .002)));
    zoom(factor, event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });

  viewport.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button')) return;
    viewport.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, event);
    viewport.classList.add('dragging');
  });
  viewport.addEventListener('pointermove', event => {
    const last = pointers.get(event.pointerId);
    if (!last) return;
    const other = [...pointers.values()].find(pointer => pointer.pointerId !== event.pointerId);
    pointers.set(event.pointerId, event);
    if (other) {
      const before = Math.hypot(last.clientX - other.clientX, last.clientY - other.clientY);
      const after = Math.hypot(event.clientX - other.clientX, event.clientY - other.clientY);
      const rect = viewport.getBoundingClientRect();
      if (before > 0) zoom(after / before, (last.clientX + other.clientX) / 2 - rect.left,
        (last.clientY + other.clientY) / 2 - rect.top);
    }
    const divisor = other ? 2 : 1;
    camera.x += (event.clientX - last.clientX) / divisor;
    camera.y += (event.clientY - last.clientY) / divisor;
    repaint();
  });
  function releasePointer(event) {
    pointers.delete(event.pointerId);
    if (!pointers.size) viewport.classList.remove('dragging');
  }
  viewport.addEventListener('lostpointercapture', releasePointer);
  viewport.addEventListener('pointerup', releasePointer);
  viewport.addEventListener('pointercancel', releasePointer);

  viewport.addEventListener('keydown', event => {
    if (event.target !== viewport) return;
    const moves = { ArrowLeft: [44, 0], ArrowRight: [-44, 0], ArrowUp: [0, 44], ArrowDown: [0, -44] };
    if (moves[event.key]) {
      const [dx, dy] = moves[event.key];
      camera.x += dx;
      camera.y += dy;
      repaint();
    } else if (event.key === '+' || event.key === '=') zoom(1.25);
    else if (event.key === '-') zoom(1 / 1.25);
    else return;
    event.preventDefault();
  });
  shell.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !selected) return;
    const { control } = selected;
    closePopup();
    control.focus({ preventScroll: true });
    event.preventDefault();
  });

  graft(root, roots);
  updateBranches();
  const observer = new ResizeObserver(() => {
    const nextWidth = viewport.clientWidth;
    const nextHeight = viewport.clientHeight;
    if (!nextWidth || !nextHeight) return;
    const first = !width || !height;
    camera.x += (nextWidth - width) / 2;
    camera.y += (nextHeight - height) / 2;
    width = nextWidth;
    height = nextHeight;
    if (first || contactView) fit();
    else repaint();
  });
  observer.observe(viewport);

  return () => {
    disposed = true;
    observer.disconnect();
    cancelAnimationFrame(frame);
  };
}
