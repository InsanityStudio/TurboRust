import React from 'react';
import ReactDOM from 'react-dom';
import GUI from './gui.jsx';

import './media-device-chooser-impl.js';
import '../prompt/prompt.js';
import './turborust-wasm-lists.js';

// Guard global `Blockly` before `Blocks` mounts so addons like `editor-stepping`
// never throw `ReferenceError: Blockly is not defined` on early VM ticks.
if (typeof window !== 'undefined' && typeof window.Blockly === 'undefined') {
  window.Blockly = {getMainWorkspace: () => null};
}

const appTarget = document.getElementById('app');
document.body.classList.add('tw-loaded');
GUI.setAppElement(appTarget);

ReactDOM.render(<GUI />, appTarget);

require('./addons');

EditorPreload.getAdvancedCustomizations().then(({userscript, userstyle}) => {
  if (userstyle) {
    const style = document.createElement('style');
    style.textContent = userstyle;
    document.body.appendChild(style);
  }

  if (userscript) {
    const script = document.createElement('script');
    script.textContent = userscript;
    document.body.appendChild(script);
  }
});
