$(function(){

    var hotSwap = function(page, pushState){
        if (pushState) history.pushState(null, null, '/' + page);
        $('.pure-menu-selected').removeClass('pure-menu-selected');
        if (page) {
            $('a[href="/' + page + '"]').parent().addClass('pure-menu-selected');
        }
        $.get('/get_page', { id: page }, function(data){
            $('main').html(data);
            if (pushState) window.scrollTo(0, 0);
        }, 'html');
    };

    $(document).on('click', '.hot-swapper', function(event){
        if (event.which !== 1 || event.metaKey || event.ctrlKey || event.shiftKey) return;
        var pageId = $(this).attr('href').slice(1);
        hotSwap(pageId, true);
        event.preventDefault();
        return false;
    });

    window.addEventListener('load', function() {
        setTimeout(function() {
            window.addEventListener('popstate', function() {
                hotSwap(location.pathname.slice(1), false);
            });
        }, 0);
    });

    if (!window.statsSource) {
        window.statsSource = new EventSource('/api/live_stats');
    }

});
