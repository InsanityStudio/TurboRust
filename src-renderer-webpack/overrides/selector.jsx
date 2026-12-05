import PropTypes from 'prop-types';
import React from 'react';
import classNames from 'classnames';
import SpriteSelectorItem from 'scratch-gui/src/containers/sprite-selector-item.jsx';
import Box from 'scratch-gui/src/components/box/box.jsx';
import ActionMenu from 'scratch-gui/src/components/action-menu/action-menu.jsx';
import SortableAsset from 'scratch-gui/src/components/asset-panel/sortable-asset.jsx';
import SortableHOC from 'scratch-gui/src/lib/sortable-hoc.jsx';
import DragConstants from 'scratch-gui/src/lib/drag-constants';

import styles from 'scratch-gui/src/components/asset-panel/selector.css';

const VIRTUALIZE_THRESHOLD = 40;
const DEFAULT_ITEM_STRIDE = 96; // 5rem (80px) item + 0.5rem top + 0.5rem bottom margins
const OVERSCAN_COUNT = 6;

class Selector extends React.Component {
    constructor (props) {
        super(props);
        this.state = {
            scrollTop: 0,
            viewportHeight: 600,
            itemStride: DEFAULT_ITEM_STRIDE
        };
        this.listAreaEl = null;
        this.scrollRafId = 0;
        this.resizeObserver = null;
        this.setListAreaRef = this.setListAreaRef.bind(this);
        this.handleScroll = this.handleScroll.bind(this);
        this.getVirtualMetrics = this.getVirtualMetrics.bind(this);
    }

    componentDidMount () {
        if (this.props.onRegisterVirtualMetrics) {
            this.props.onRegisterVirtualMetrics(this.getVirtualMetrics);
        }
        this.measureViewport();
        this.scrollSelectedIntoViewIfNeeded(true);
    }

    componentDidUpdate (prevProps) {
        if (this.props.onRegisterVirtualMetrics !== prevProps.onRegisterVirtualMetrics &&
            this.props.onRegisterVirtualMetrics) {
            this.props.onRegisterVirtualMetrics(this.getVirtualMetrics);
        }
        if (prevProps.selectedItemIndex !== this.props.selectedItemIndex ||
            prevProps.items.length !== this.props.items.length) {
            this.scrollSelectedIntoViewIfNeeded(false);
        }
        this.measureItemStride();
    }

    componentWillUnmount () {
        if (this.props.onRegisterVirtualMetrics) {
            this.props.onRegisterVirtualMetrics(null);
        }
        if (this.scrollRafId) {
            cancelAnimationFrame(this.scrollRafId);
            this.scrollRafId = 0;
        }
        if (this.resizeObserver) {
            this.resizeObserver.disconnect();
            this.resizeObserver = null;
        }
    }

    isVirtualized () {
        const {items} = this.props;
        if (!items || items.length <= VIRTUALIZE_THRESHOLD) {
            return false;
        }
        // Stay 100% compatible with the folders addon if non-string folder nodes exist
        for (let i = 0; i < Math.min(items.length, 20); i++) {
            if (items[i] && typeof items[i].name !== 'string') {
                return false;
            }
        }
        return true;
    }

    getVirtualMetrics () {
        return {
            enabled: this.isVirtualized(),
            listEl: this.listAreaEl,
            itemStride: this.state.itemStride
        };
    }

    setListAreaRef (el) {
        if (this.listAreaEl === el) return;
        if (this.resizeObserver && this.listAreaEl) {
            this.resizeObserver.unobserve(this.listAreaEl);
        }
        this.listAreaEl = el;
        if (el) {
            if (typeof ResizeObserver === 'function') {
                if (!this.resizeObserver) {
                    this.resizeObserver = new ResizeObserver(() => {
                        this.measureViewport();
                    });
                }
                this.resizeObserver.observe(el);
            }
            this.measureViewport();
        }
    }

    measureViewport () {
        if (!this.listAreaEl) return;
        const h = this.listAreaEl.clientHeight;
        if (h > 0 && Math.abs(h - this.state.viewportHeight) > 4) {
            this.setState({viewportHeight: h});
        }
        this.measureItemStride();
    }

    measureItemStride () {
        if (!this.listAreaEl || !this.isVirtualized()) return;
        const firstTile = this.listAreaEl.querySelector(`.${styles.listItem}`);
        if (!firstTile) return;
        const rect = firstTile.getBoundingClientRect();
        if (rect.height > 20) {
            const cs = window.getComputedStyle(firstTile);
            const mt = parseFloat(cs.marginTop) || 0;
            const mb = parseFloat(cs.marginBottom) || 0;
            const stride = Math.round(rect.height + mt + mb);
            if (stride > 24 && Math.abs(stride - this.state.itemStride) > 2) {
                this.setState({itemStride: stride});
            }
        }
    }

    scrollSelectedIntoViewIfNeeded (forceCenter) {
        if (!this.listAreaEl || !this.isVirtualized()) return;
        const idx = this.props.selectedItemIndex;
        if (typeof idx !== 'number' || idx < 0) return;
        const stride = this.state.itemStride;
        const itemTop = idx * stride;
        const itemBottom = itemTop + stride;
        const viewTop = this.listAreaEl.scrollTop;
        const viewHeight = this.listAreaEl.clientHeight || this.state.viewportHeight;
        const viewBottom = viewTop + viewHeight;

        if (itemTop < viewTop || itemBottom > viewBottom) {
            const targetTop = forceCenter
                ? Math.max(0, itemTop - Math.floor((viewHeight - stride) / 2))
                : (itemTop < viewTop ? itemTop : Math.max(0, itemBottom - viewHeight));
            this.listAreaEl.scrollTop = targetTop;
            if (Math.abs(targetTop - this.state.scrollTop) > 1) {
                this.setState({scrollTop: targetTop});
            }
        }
    }

    handleScroll () {
        if (this.scrollRafId || !this.listAreaEl) return;
        this.scrollRafId = requestAnimationFrame(() => {
            this.scrollRafId = 0;
            if (!this.listAreaEl) return;
            const nextTop = this.listAreaEl.scrollTop;
            if (Math.abs(nextTop - this.state.scrollTop) >= 16) {
                this.setState({scrollTop: nextTop});
            }
        });
    }

    renderItem (item, index, orderIndex, isRelevantDrag) {
        const {
            dragType,
            selectedItemIndex,
            draggingIndex,
            onAddSortable,
            onRemoveSortable,
            onDeleteClick,
            onDuplicateClick,
            onExportClick,
            onItemClick
        } = this.props;

        return (
            <SortableAsset
                id={item.name}
                index={orderIndex}
                key={`${item.name}-${index}`}
                onAddSortable={onAddSortable}
                onRemoveSortable={onRemoveSortable}
            >
                <SpriteSelectorItem
                    asset={item.asset}
                    className={classNames(styles.listItem, {
                        [styles.placeholder]: isRelevantDrag && index === draggingIndex
                    })}
                    costumeURL={item.url}
                    details={item.details}
                    dragPayload={item.dragPayload}
                    dragType={dragType}
                    id={index}
                    index={index}
                    name={item.name}
                    number={index + 1 /* 1-indexed */}
                    selected={index === selectedItemIndex}
                    onClick={onItemClick}
                    onDeleteButtonClick={onDeleteClick}
                    onDuplicateButtonClick={onDuplicateClick}
                    onExportButtonClick={onExportClick}
                />
            </SortableAsset>
        );
    }

    render () {
        const {
            buttons,
            containerRef,
            dragType,
            isRtl,
            items,
            draggingType,
            ordering
        } = this.props;

        const isRelevantDrag = draggingType === dragType;
        const virtualized = this.isVirtualized();

        let newButtonSection = null;
        if (buttons.length > 0) {
            const {img, title, onClick} = buttons[0];
            const moreButtons = buttons.slice(1);
            newButtonSection = (
                <Box className={styles.newButtons}>
                    <ActionMenu
                        img={img}
                        moreButtons={moreButtons}
                        title={title}
                        tooltipPlace={isRtl ? 'left' : 'right'}
                        onClick={onClick}
                    />
                </Box>
            );
        }

        let listContent;
        if (virtualized) {
            const {scrollTop, viewportHeight, itemStride} = this.state;
            const totalCount = items.length;
            const startIndex = Math.max(0, Math.floor(scrollTop / itemStride) - OVERSCAN_COUNT);
            const endIndex = Math.min(
                totalCount - 1,
                Math.ceil((scrollTop + viewportHeight) / itemStride) + OVERSCAN_COUNT
            );

            const topSpacerHeight = startIndex * itemStride;
            const bottomSpacerHeight = Math.max(0, (totalCount - 1 - endIndex) * itemStride);

            const visibleNodes = [];
            for (let displayPos = startIndex; displayPos <= endIndex; displayPos++) {
                const realIndex = (isRelevantDrag && ordering.length === totalCount)
                    ? ordering[displayPos]
                    : displayPos;
                const item = items[realIndex];
                if (!item) continue;
                visibleNodes.push(this.renderItem(item, realIndex, displayPos, isRelevantDrag));
            }

            listContent = (
                <React.Fragment>
                    {topSpacerHeight > 0 ? (
                        <div
                            style={{
                                height: `${topSpacerHeight}px`,
                                width: '100%',
                                flexShrink: 0,
                                order: -1
                            }}
                        />
                    ) : null}
                    {visibleNodes}
                    {bottomSpacerHeight > 0 ? (
                        <div
                            style={{
                                height: `${bottomSpacerHeight}px`,
                                width: '100%',
                                flexShrink: 0,
                                order: totalCount + 1
                            }}
                        />
                    ) : null}
                </React.Fragment>
            );
        } else {
            listContent = items.map((item, index) => {
                const orderIndex = isRelevantDrag ? ordering.indexOf(index) : index;
                return this.renderItem(item, index, orderIndex, isRelevantDrag);
            });
        }

        return (
            <Box
                className={styles.wrapper}
                componentRef={containerRef}
            >
                <Box
                    className={styles.listArea}
                    componentRef={this.setListAreaRef}
                    onScroll={virtualized ? this.handleScroll : undefined}
                >
                    {listContent}
                </Box>
                {newButtonSection}
            </Box>
        );
    }
}

Selector.propTypes = {
    buttons: PropTypes.arrayOf(PropTypes.shape({
        title: PropTypes.string.isRequired,
        img: PropTypes.string.isRequired,
        onClick: PropTypes.func
    })),
    containerRef: PropTypes.func,
    dragType: PropTypes.oneOf(Object.keys(DragConstants)),
    draggingIndex: PropTypes.number,
    draggingType: PropTypes.oneOf(Object.keys(DragConstants)),
    isRtl: PropTypes.bool,
    items: PropTypes.arrayOf(PropTypes.shape({
        url: PropTypes.string,
        name: PropTypes.any // modified by folders addon
    })),
    onAddSortable: PropTypes.func,
    onDeleteClick: PropTypes.func,
    onDuplicateClick: PropTypes.func,
    onExportClick: PropTypes.func,
    onItemClick: PropTypes.func.isRequired,
    onRegisterVirtualMetrics: PropTypes.func,
    onRemoveSortable: PropTypes.func,
    ordering: PropTypes.arrayOf(PropTypes.number),
    selectedItemIndex: PropTypes.number.isRequired
};

export default SortableHOC(Selector);
