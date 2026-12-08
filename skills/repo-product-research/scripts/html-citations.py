from html.parser import HTMLParser
import json, sys

VOID_TAGS = {
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr',
}
FOREIGN_ROOTS = {'svg', 'math'}
SVG_HTML_INTEGRATION_POINTS = {'foreignobject', 'desc', 'title'}
MATHML_HTML_ENCODINGS = {'text/html', 'application/xhtml+xml'}


class DuplicateJsonKey(ValueError):
    pass


def unique_json_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise DuplicateJsonKey()
    return result


class Parser(HTMLParser):
    blocks = {
        'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt',
        'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
        'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section',
        'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul',
    }

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tags = []
        self.anchors = []
        self.active = None
        self.skip = 0
        self.noscript_depth = 0
        # Track active parser namespace: 'html', 'svg', or 'math'
        self.ns_stack = ['html']
        self.figure_counter = 0
        self.figure_stack = []
        self.source_index_depth = 0
        self.exact_source_index_depth = 0
        self.article_item_stack = []
        self.reader_step_stack = []
        self.node_group_stack = []
        self.active_script = None
        self.class_stage_counter = 0
        self.class_stage_stack = []
        self.class_card_depth = 0
        self.diagram_stage_counter = 0
        self.diagram_stage_stack = []
        self.svg_counter = 0
        self.svg_stack = []
        self.node_stack = []
        self.item_stack = []
        self.open_frames = []
        self.text = []
        self.styles = []
        self._in_active_style = False
        self._cur_style = []
        self.errors = []

    def _current_ns(self):
        return self.ns_stack[-1]

    def _in_html_context(self):
        return self._current_ns() == 'html'

    def _current_figure(self):
        return self.figure_stack[-1] if self.figure_stack else None

    def _current_class_stage(self):
        return self.class_stage_stack[-1] if self.class_stage_stack else None

    def _current_node_id(self):
        return self.node_stack[-1] if self.node_stack else None

    def _current_item_id(self):
        return self.item_stack[-1] if self.item_stack else None

    def _current_diagram_stage(self):
        return self.diagram_stage_stack[-1] if self.diagram_stage_stack else None

    def _current_svg_index(self):
        return self.svg_stack[-1] if self.svg_stack else None

    def _current_article_item(self):
        return self.article_item_stack[-1] if self.article_item_stack else None

    def _push_frame(self, tag, d):
        cur_ns = self._current_ns()
        is_code_or_tpl = (tag in ('script', 'style')) or (tag == 'template' and cur_ns == 'html')
        is_noscript = tag == 'noscript' and cur_ns == 'html'
        pushed_ns = False
        if tag == 'svg':
            self.ns_stack.append('svg')
            pushed_ns = True
        elif tag == 'math':
            self.ns_stack.append('math')
            pushed_ns = True
        elif cur_ns == 'svg' and tag in SVG_HTML_INTEGRATION_POINTS:
            self.ns_stack.append('html')
            pushed_ns = True
        elif cur_ns == 'math' and tag == 'annotation-xml':
            enc = (d.get('encoding') or '').strip().lower()
            if enc in MATHML_HTML_ENCODINGS:
                self.ns_stack.append('html')
                pushed_ns = True
        self_inert = (self.skip > 0) or (self.noscript_depth > 0) or is_code_or_tpl or is_noscript
        is_figure = tag == 'figure' and not self_inert
        is_source_index = (
            not self_inert
            and (d.get('id') == 'diagram-source-index' or 'data-diagram-source-index' in d)
        )
        is_exact_source_index = (
            not self_inert
            and d.get('id') == 'diagram-source-index'
        )
        is_source_article = (
            not self_inert
            and self.exact_source_index_depth > 0
            and tag == 'article'
        )
        raw_diagram_kind = d.get('data-diagram-kind')
        diagram_kind_attr = (
            raw_diagram_kind.strip()
            if (
                not self_inert
                and self.source_index_depth == 0
                and self.exact_source_index_depth == 0
                and not is_source_index
                and isinstance(raw_diagram_kind, str)
                and raw_diagram_kind.strip()
            )
            else None
        )
        is_svg_root = not self_inert and tag == 'svg'
        is_class_stage = (
            not self_inert
            and self.source_index_depth == 0
            and not is_source_index
            and d.get('data-diagram-kind') == 'interactive-class'
        )
        cls_tokens = (d.get('class') or '').split()
        is_html_list = not self_inert and cur_ns == 'html' and tag in ('ol', 'ul', 'menu')
        is_reader_list = (
            is_html_list and self.exact_source_index_depth > 0
            and tag == 'ol' and 'reader-steps' in cls_tokens
        )
        is_reader_step = (
            not self_inert and cur_ns == 'html' and tag == 'li' and 'reader-step' in cls_tokens
            and bool(self.open_frames) and self.open_frames[-1]['is_reader_list']
        )
        is_node_group = not self_inert and 'node-group' in cls_tokens
        raw_eid = d.get('data-entity-id')
        is_class_card = (
            not self_inert
            and self.source_index_depth == 0
            and len(self.class_stage_stack) > 0
            and ('entity-card' in cls_tokens)
            and isinstance(raw_eid, str)
            and bool(raw_eid.strip())
        )
        raw_node_id = d.get('data-node-id')
        node_id = (
            raw_node_id.strip()
            if (not self_inert and isinstance(raw_node_id, str) and raw_node_id.strip())
            else None
        )
        raw_item_id = d.get('data-item-id')
        item_id = (
            raw_item_id.strip()
            if (not self_inert and isinstance(raw_item_id, str) and raw_item_id.strip())
            else None
        )
        raw_certainty = d.get('data-certainty')
        article_certainty = (
            raw_certainty.strip()
            if (isinstance(raw_certainty, str) and raw_certainty.strip())
            else None
        )
        if is_code_or_tpl:
            self.skip += 1
        if is_noscript:
            self.noscript_depth += 1
        if is_figure:
            self.figure_counter += 1
            self.figure_stack.append(self.figure_counter)
        if is_source_index:
            self.source_index_depth += 1
        if is_exact_source_index:
            self.exact_source_index_depth += 1
        if is_source_article:
            self.article_item_stack.append((item_id or '', article_certainty))
        if is_reader_step:
            self.reader_step_stack.append(d.get('data-reader-step-id'))
        if is_node_group:
            self.node_group_stack.append(raw_item_id)
        if diagram_kind_attr is not None:
            self.diagram_stage_counter += 1
            self.diagram_stage_stack.append((self.diagram_stage_counter, diagram_kind_attr))
        if is_svg_root:
            self.svg_counter += 1
            self.svg_stack.append(self.svg_counter)
        if is_class_stage:
            self.class_stage_counter += 1
            self.class_stage_stack.append(self.class_stage_counter)
        if is_class_card:
            self.class_card_depth += 1
        if node_id is not None:
            self.node_stack.append(node_id)
        if item_id is not None:
            self.item_stack.append(item_id)
        return {
            'tag': tag,
            'is_code_or_tpl': is_code_or_tpl,
            'is_noscript': is_noscript,
            'pushed_ns': pushed_ns,
            'is_figure': is_figure,
            'is_source_index': is_source_index,
            'is_exact_source_index': is_exact_source_index,
            'is_source_article': is_source_article,
            'is_html_list': is_html_list,
            'is_reader_list': is_reader_list,
            'is_reader_step': is_reader_step,
            'is_node_group': is_node_group,
            'diagram_kind_attr': diagram_kind_attr,
            'is_svg_root': is_svg_root,
            'is_class_stage': is_class_stage,
            'is_class_card': is_class_card,
            'has_node_id': node_id is not None,
            'has_item_id': item_id is not None,
        }

    def _pop_frame(self, frame):
        if frame['is_code_or_tpl'] and self.skip:
            self.skip -= 1
        if frame['is_noscript'] and self.noscript_depth:
            self.noscript_depth -= 1
        if frame['pushed_ns'] and len(self.ns_stack) > 1:
            self.ns_stack.pop()
        if frame['is_figure'] and self.figure_stack:
            self.figure_stack.pop()
        if frame['is_source_index'] and self.source_index_depth:
            self.source_index_depth -= 1
        if frame['is_exact_source_index'] and self.exact_source_index_depth:
            self.exact_source_index_depth -= 1
        if frame['is_source_article'] and self.article_item_stack:
            self.article_item_stack.pop()
        if frame['is_reader_step']:
            self.reader_step_stack.pop()
        if frame['is_node_group']:
            self.node_group_stack.pop()
        if frame['diagram_kind_attr'] is not None and self.diagram_stage_stack:
            self.diagram_stage_stack.pop()
        if frame['is_svg_root'] and self.svg_stack:
            self.svg_stack.pop()
        if frame['is_class_stage'] and self.class_stage_stack:
            self.class_stage_stack.pop()
        if frame['is_class_card'] and self.class_card_depth:
            self.class_card_depth -= 1
        if frame['has_node_id'] and self.node_stack:
            self.node_stack.pop()
        if frame['has_item_id'] and self.item_stack:
            self.item_stack.pop()

    def _record_start(self, tag, attrs, self_closing=False):
        if not self.skip and self.active is None and tag in self.blocks:
            self.text.append('\n')
        d = {}
        duplicates = []
        for k, v in attrs:
            if k in d:
                duplicates.append(k)
            d[k] = v
        in_code_or_tpl = self.skip > 0
        inert = in_code_or_tpl or self.noscript_depth > 0
        was_foreign = not self._in_html_context()
        if tag == 'li' and not inert and not was_foreign and self.reader_step_stack:
            # Starting the next list item implicitly closes the current one. A
            # nested list has its own items and must not close the reader step.
            for idx in range(len(self.open_frames) - 1, -1, -1):
                if self.open_frames[idx]['is_html_list']:
                    break
                if self.open_frames[idx]['is_reader_step']:
                    while len(self.open_frames) > idx:
                        self._pop_frame(self.open_frames.pop())
                    break
        pre_in_class_card = self.class_card_depth > 0
        node_group_item_id = self.node_group_stack[-1] if self.node_group_stack else None
        frame = self._push_frame(tag, d)
        in_reader_step = bool(self.reader_step_stack) and not inert and not frame['is_code_or_tpl'] and not frame['is_noscript']
        reader_step_id = self.reader_step_stack[-1] if in_reader_step else None
        is_inert_shell = frame['is_code_or_tpl'] or frame['is_noscript']
        fig_idx = self._current_figure()
        in_src_idx = self.source_index_depth > 0
        in_exact_src_idx = self.exact_source_index_depth > 0
        cur_art = self._current_article_item()
        cur_stage = self._current_diagram_stage()
        svg_idx = self._current_svg_index()
        class_stage_idx = self._current_class_stage()
        node_id = self._current_node_id()
        item_id = self._current_item_id()
        self.tags.append({
            'name': tag,
            'attrs': d,
            'inert': inert,
            'isInertShell': is_inert_shell,
            'inHtmlNamespace': not was_foreign,
            'inTemplateOrCode': in_code_or_tpl,
            'figureIndex': fig_idx,
            'inSourceIndex': in_src_idx,
            'inExactSourceIndex': in_exact_src_idx,
            'isExactSourceIndexRoot': frame['is_exact_source_index'],
            'inSourceArticle': cur_art is not None,
            'isSourceArticle': frame['is_source_article'],
            'articleItemId': cur_art[0] if cur_art is not None else None,
            'articleCertainty': cur_art[1] if cur_art is not None else None,
            'inReaderStep': in_reader_step,
            'readerStepId': reader_step_id,
            'isReaderStep': frame['is_reader_step'],
            'inSvg': 'svg' in self.ns_stack,
            'svgIndex': svg_idx,
            'diagramKindAttr': frame['diagram_kind_attr'],
            'stageIndex': cur_stage[0] if cur_stage is not None else None,
            'stageKind': cur_stage[1] if cur_stage is not None else None,
            'isClassStage': frame['is_class_stage'],
            'classStageIndex': class_stage_idx,
            'inClassCard': pre_in_class_card,
            'nodeId': node_id,
            'itemId': item_id,
            'nodeGroupItemId': node_group_item_id,
        })
        if tag == 'script':
            self.active_script = self.tags[-1]
            self.active_script['scriptBody'] = ''
        if duplicates:
            self.errors.append('duplicate attributes on ' + tag + ': ' + ','.join(duplicates))
        if tag == 'a':
            if self.active is not None:
                self.errors.append('nested anchor')
            else:
                self.active = {
                    'attrs': d,
                    'text': '',
                    'inert': inert,
                    'inTemplateOrCode': in_code_or_tpl,
                    'figureIndex': fig_idx,
                    'inSourceIndex': in_src_idx,
                    'inExactSourceIndex': in_exact_src_idx,
                    'inSourceArticle': cur_art is not None,
                    'articleItemId': cur_art[0] if cur_art is not None else None,
                    'inReaderStep': in_reader_step,
                    'readerStepId': reader_step_id,
                    'nodeId': node_id,
                    'itemId': item_id,
                }
        # HTML5 semantics: trailing '/>' is ignored on non-void HTML elements, including inside
        # SVG (<foreignObject>/<desc>/<title>) and MathML HTML-encoded <annotation-xml> integration
        # points. Non-HTML <annotation-xml encoding="application/xml"> stays foreign so <template/>
        # self-closes cleanly.
        closes_immediately = (tag in VOID_TAGS and not was_foreign) or (self_closing and (was_foreign or tag in FOREIGN_ROOTS))
        if tag == 'style' and not in_code_or_tpl and not closes_immediately:
            self._in_active_style = True
            self._cur_style = []
        if closes_immediately:
            if tag == 'script':
                self._finish_active_script()
            if tag == 'a' and self.active is not None:
                self.anchors.append(self.active)
                self.active = None
            self._pop_frame(frame)
            if not self.skip and self.active is None and tag in self.blocks:
                self.text.append('\n')
        else:
            self.open_frames.append(frame)

    def _finish_active_script(self):
        if self.active_script is None:
            return
        if self.active_script['attrs'].get('id') == 'scenario-meta':
            # Retain duplicate-key evidence before JSON.parse collapses
            # duplicate members during the scenario href masking pass.
            try:
                json.loads(self.active_script['scriptBody'], object_pairs_hook=unique_json_object)
            except DuplicateJsonKey:
                self.active_script['duplicateJsonKey'] = True
            except (ValueError, RecursionError):
                pass
        self.active_script = None

    def handle_starttag(self, tag, attrs):
        self._record_start(tag, attrs, self_closing=False)

    def handle_startendtag(self, tag, attrs):
        self._record_start(tag, attrs, self_closing=True)

    def handle_endtag(self, tag):
        if tag == 'script':
            self._finish_active_script()
        if tag in VOID_TAGS and self._in_html_context():
            return
        if tag == 'style' and self._in_active_style:
            self.styles.append(''.join(self._cur_style))
            self._in_active_style = False
            self._cur_style = []
        if tag == 'a' and self.active is not None:
            self.anchors.append(self.active)
            self.active = None
        for idx in range(len(self.open_frames) - 1, -1, -1):
            if self.open_frames[idx]['tag'] == tag:
                while len(self.open_frames) > idx:
                    self._pop_frame(self.open_frames.pop())
                break
        if not self.skip and self.active is None and tag in self.blocks:
            self.text.append('\n')

    def handle_data(self, data):
        if self.active_script is not None:
            self.active_script['scriptBody'] += data
        if self._in_active_style:
            self._cur_style.append(data)
        if not self.skip:
            if self.active is not None:
                self.active['text'] += data
            else:
                self.text.append(data)

    def close(self):
        super().close()
        self._finish_active_script()
        if self._in_active_style:
            self.styles.append(''.join(self._cur_style))
            self._in_active_style = False
            self._cur_style = []
        if self.active is not None:
            self.errors.append('unclosed anchor')


p = Parser()
try:
    p.feed(sys.stdin.buffer.read().decode('utf-8'))
    p.close()
    sys.stdout.buffer.write(
        json.dumps(
            {'tags': p.tags, 'anchors': p.anchors, 'text': ''.join(p.text), 'styles': p.styles, 'errors': p.errors},
            ensure_ascii=False,
        ).encode('utf-8')
    )
except Exception as e:
    sys.stdout.buffer.write(json.dumps({'error': str(e)}).encode('utf-8'))
    sys.exit(1)
